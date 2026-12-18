import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StudioActionItem, StudioReportDocument, StudioScopeRef } from './studioArtifactTypes';
import {
  buildDeterministicReport,
  buildDeterministicSingleSection,
  createDefaultReportCustomization,
  downloadReportFile,
  extractBalancedJsonObject,
  formatReportMarkdown,
  formatReportPrintableHtml,
  formatReportWordHtml,
  MAX_AI_JSON_CHARS,
  MAX_REPORT_SECTIONS,
  mergeRegeneratedSectionIntoLatest,
  mergeReportDocWithLatestLocks,
  parseAiReportJson,
  parseAiSingleSectionJson,
  parseReportMarkdownBlocks,
  REPORT_TEMPLATE_ORDER,
  REPORT_TEMPLATE_PRESETS,
  type ReportLectureInput,
} from './studioReportEngine';

const SCOPE: StudioScopeRef = { scopeKind: 'lecture', scopeId: 'lec_algo_1' };

const SAMPLE_LECTURES: readonly ReportLectureInput[] = [
  {
    refId: 'L1',
    lectureId: 'lec_algo_1',
    lectureTitle: 'Shortest Paths & Graph Review',
    durationMs: 2_400_000,
    publicBlocks: [
      {
        id: 'b_h1',
        lectureId: 'lec_algo_1',
        type: 'h2',
        contentMd: '## Dijkstra Algorithm',
        audioStartMs: 60_000,
        status: 'stable',
      },
      {
        id: 'b_def',
        lectureId: 'lec_algo_1',
        type: 'callout',
        calloutKind: 'definition',
        contentMd: '**Dijkstra**: Greedy shortest-path algorithm for non-negative edge weights.',
        audioStartMs: 120_000,
        status: 'stable',
      },
      {
        id: 'b_math',
        lectureId: 'lec_algo_1',
        type: 'math',
        contentMd: '$$O((V + E) \\log V)$$',
        audioStartMs: 185_000,
        status: 'stable',
      },
      {
        id: 'b_trap',
        lectureId: 'lec_algo_1',
        type: 'callout',
        calloutKind: 'exam_tip',
        contentMd: 'Watch out: Dijkstra fails on negative edge weights; use Bellman-Ford instead.',
        audioStartMs: 310_000,
        status: 'stable',
      },
      {
        id: 'b_h2',
        lectureId: 'lec_algo_1',
        type: 'h2',
        contentMd: '## Team Decisions & Next Steps',
        audioStartMs: 600_000,
        status: 'stable',
      },
      {
        id: 'b_dec',
        lectureId: 'lec_algo_1',
        type: 'bullet',
        contentMd: '- Decided to adopt binary heap priority queue for lab benchmark.',
        audioStartMs: 640_000,
        status: 'stable',
      },
      {
        id: 'b_todo',
        lectureId: 'lec_algo_1',
        type: 'bullet',
        contentMd: '- [ ] Submit benchmark harness before Friday',
        audioStartMs: 700_000,
        status: 'stable',
      },
      {
        id: 'b_q',
        lectureId: 'lec_algo_1',
        type: 'paragraph',
        contentMd: 'Should we compare Fibonacci heap runtime on sparse graphs?',
        audioStartMs: 780_000,
        status: 'stable',
      },
    ],
  },
];

const SAMPLE_ACTIONS: readonly StudioActionItem[] = [
  {
    id: 'act_1',
    schemaVersion: 1,
    scopeKind: 'lecture',
    scopeId: 'lec_algo_1',
    title: 'Benchmark Dijkstra on 100k nodes',
    status: 'open',
    assignee: 'Minh',
    isMine: false,
    dueDate: 'Friday',
    dueIsoDate: '2026-05-01',
    priority: 'high',
    category: 'homework',
    sourceRef: {
      lectureId: 'lec_algo_1',
      lectureTitle: 'Shortest Paths & Graph Review',
      blockId: 'b_todo',
      audioStartMs: 700_000,
    },
    origin: 'ai',
    createdAt: 100,
    updatedAt: 100,
  },
  {
    id: 'act_2',
    schemaVersion: 1,
    scopeKind: 'lecture',
    scopeId: 'lec_algo_1',
    title: 'Confirm sparse graph test dataset',
    status: 'needs_clarification',
    assignee: null,
    isMine: false,
    dueDate: null,
    priority: 'medium',
    category: 'clarify',
    origin: 'ai',
    createdAt: 101,
    updatedAt: 101,
  },
];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('studioReportEngine', () => {
  it('builds deterministic reports for all 5 templates with grounded section content', () => {
    for (const templateId of REPORT_TEMPLATE_ORDER) {
      const preset = REPORT_TEMPLATE_PRESETS[templateId];
      const customization = createDefaultReportCustomization(templateId, 'en');
      const doc = buildDeterministicReport({
        scope: SCOPE,
        scopeTitle: 'Shortest Paths',
        lectures: SAMPLE_LECTURES,
        templateId,
        customization,
        actionItems: SAMPLE_ACTIONS,
        nowMs: 1_700_000_000_000,
      });

      expect(doc).not.toBeNull();
      expect(doc!.templateId).toBe(templateId);
      expect(doc!.sections.map((s) => s.kind)).toEqual([...preset.defaultSections]);
      for (const sec of doc!.sections) {
        expect(sec.bodyMd.trim().length).toBeGreaterThan(0);
        expect(sec.enabled).toBe(true);
        expect(sec.lockedByUser).toBe(false);
      }
    }

    const meetingDoc = buildDeterministicReport({
      scope: SCOPE,
      scopeTitle: 'Shortest Paths',
      lectures: SAMPLE_LECTURES,
      templateId: 'meeting_minutes',
      customization: createDefaultReportCustomization('meeting_minutes', 'en'),
      actionItems: SAMPLE_ACTIONS,
      nowMs: 1000,
    })!;
    const actionsSection = meetingDoc.sections.find((s) => s.kind === 'action_items')!;
    expect(actionsSection.bodyMd).toContain('Benchmark Dijkstra on 100k nodes');
    expect(actionsSection.bodyMd).toContain('Owner: Minh');
    expect(actionsSection.bodyMd).toContain('Due: Friday');
    const decisionsSection = meetingDoc.sections.find((s) => s.kind === 'key_decisions')!;
    expect(decisionsSection.bodyMd).toContain('binary heap priority queue');
    const questionsSection = meetingDoc.sections.find((s) => s.kind === 'open_questions')!;
    expect(questionsSection.bodyMd).toContain('Fibonacci heap');
    expect(questionsSection.bodyMd).toContain('Confirm sparse graph test dataset');

    const cornellDoc = buildDeterministicReport({
      scope: SCOPE,
      scopeTitle: 'Shortest Paths',
      lectures: SAMPLE_LECTURES,
      templateId: 'cornell_notes',
      customization: createDefaultReportCustomization('cornell_notes', 'en'),
      nowMs: 1000,
    })!;
    const cornellSection = cornellDoc.sections.find((s) => s.kind === 'cornell_table')!;
    expect(cornellSection.bodyMd).toContain('| Cue / Concept | Notes & Evidence |');
    expect(cornellSection.bodyMd).toContain('Dijkstra Algorithm');

    const studyDoc = buildDeterministicReport({
      scope: SCOPE,
      scopeTitle: 'Shortest Paths',
      lectures: SAMPLE_LECTURES,
      templateId: 'study_guide',
      customization: createDefaultReportCustomization('study_guide', 'en'),
      nowMs: 1000,
    })!;
    const trapsSection = studyDoc.sections.find((s) => s.kind === 'exam_traps')!;
    expect(trapsSection.bodyMd).toContain('negative edge weights');
    const glossarySection = studyDoc.sections.find((s) => s.kind === 'glossary')!;
    expect(glossarySection.bodyMd).toContain('**Dijkstra**');

    const analyticalDoc = buildDeterministicReport({
      scope: SCOPE,
      scopeTitle: 'Shortest Paths',
      lectures: SAMPLE_LECTURES,
      templateId: 'analytical_report',
      customization: createDefaultReportCustomization('analytical_report', 'en'),
      nowMs: 1000,
    })!;
    const matrixSection = analyticalDoc.sections.find((s) => s.kind === 'comparison_matrix')!;
    expect(matrixSection.bodyMd).toContain('| Topic | Core Focus | Supporting Details |');
    const timelineSection = analyticalDoc.sections.find((s) => s.kind === 'timeline')!;
    expect(timelineSection.bodyMd).toContain('[01:00]');
  });

  it('returns null when scope has zero substantive public blocks and respects includeTimestamps=false', () => {
    const emptyDoc = buildDeterministicReport({
      scope: SCOPE,
      lectures: [
        {
          lectureId: 'lec_empty',
          lectureTitle: 'Empty',
          publicBlocks: [
            {
              id: 'b_ret',
              lectureId: 'lec_empty',
              type: 'paragraph',
              contentMd: 'Retracted text',
              audioStartMs: 0,
              status: 'retracted',
            },
          ],
        },
      ],
      templateId: 'executive_summary',
      customization: createDefaultReportCustomization('executive_summary', 'en'),
    });
    expect(emptyDoc).toBeNull();

    const noTsDoc = buildDeterministicReport({
      scope: SCOPE,
      lectures: SAMPLE_LECTURES,
      templateId: 'analytical_report',
      customization: {
        ...createDefaultReportCustomization('analytical_report', 'en'),
        includeTimestamps: false,
      },
      nowMs: 1000,
    })!;
    for (const sec of noTsDoc.sections) {
      expect(sec.bodyMd).not.toMatch(/\[\d{2}:\d{2}\]/);
    }
  });

  it('preserves user-locked sections verbatim across deterministic and AI regeneration', () => {
    const initial = buildDeterministicReport({
      scope: SCOPE,
      scopeTitle: 'Shortest Paths',
      lectures: SAMPLE_LECTURES,
      templateId: 'executive_summary',
      customization: createDefaultReportCustomization('executive_summary', 'en'),
      nowMs: 1000,
    })!;

    const lockedExisting: StudioReportDocument = {
      ...initial,
      sections: [
        {
          ...initial.sections[0]!,
          heading: 'My Custom Executive Heading',
          bodyMd: 'Hand-crafted executive conclusion that MUST stay intact.',
          enabled: true,
          lockedByUser: true,
          citations: [{ lectureId: 'lec_algo_1', blockId: 'b_def', audioStartMs: 120_000 }],
        },
        ...initial.sections.slice(1),
        {
          id: 'repsec_custom_99',
          kind: 'custom',
          heading: 'Advisor Sign-off',
          bodyMd: 'Approved by Prof. Lan.',
          enabled: false,
          lockedByUser: true,
          citations: [],
        },
      ],
    };

    const regenDet = buildDeterministicReport({
      scope: SCOPE,
      scopeTitle: 'Shortest Paths',
      lectures: SAMPLE_LECTURES,
      templateId: 'executive_summary',
      customization: {
        ...createDefaultReportCustomization('executive_summary', 'en'),
        depth: 'comprehensive',
      },
      existingDoc: lockedExisting,
      nowMs: 2000,
    })!;

    expect(regenDet.id).toBe(initial.id);
    expect(regenDet.createdAt).toBe(1000);
    expect(regenDet.updatedAt).toBe(2000);
    const lockedOverview = regenDet.sections.find((s) => s.kind === 'executive_overview')!;
    expect(lockedOverview.heading).toBe('My Custom Executive Heading');
    expect(lockedOverview.bodyMd).toBe('Hand-crafted executive conclusion that MUST stay intact.');
    expect(lockedOverview.lockedByUser).toBe(true);
    expect(lockedOverview.citations).toEqual([
      { lectureId: 'lec_algo_1', blockId: 'b_def', audioStartMs: 120_000 },
    ]);
    const customLocked = regenDet.sections.find((s) => s.id === 'repsec_custom_99')!;
    expect(customLocked).toBeDefined();
    expect(customLocked.enabled).toBe(false);
    expect(customLocked.bodyMd).toBe('Approved by Prof. Lan.');

    // AI JSON regeneration must ALSO preserve locked sections verbatim
    const aiRaw = [
      '<think>planning report structure</think>',
      '```json',
      JSON.stringify({
        title: 'AI Shortest Paths Brief',
        subtitle: 'Refined overview',
        sections: [
          {
            kind: 'executive_overview',
            heading: 'AI Overwrite Attempt',
            bodyMd: 'This MUST NOT overwrite the locked section!',
            citations: [{ lectureRef: 'L1', timestamp: '01:00' }],
          },
          {
            kind: 'key_concepts',
            heading: 'Core Concepts',
            bodyMd: '- **Dijkstra** runs in $O((V+E)\\log V)$ with a binary heap.',
            citations: [{ lectureRef: 'L1', timestamp: '03:05' }],
          },
        ],
      }),
      '```',
    ].join('\n');

    const aiDoc = parseAiReportJson(aiRaw, SAMPLE_LECTURES, SCOPE, {
      scopeTitle: 'Shortest Paths',
      templateId: 'executive_summary',
      customization: createDefaultReportCustomization('executive_summary', 'en'),
      existingDoc: lockedExisting,
      nowMs: 3000,
    })!;

    expect(aiDoc.title).toBe('AI Shortest Paths Brief');
    expect(aiDoc.subtitle).toBe('Refined overview');
    const aiLocked = aiDoc.sections.find((s) => s.kind === 'executive_overview')!;
    expect(aiLocked.heading).toBe('My Custom Executive Heading');
    expect(aiLocked.bodyMd).toBe('Hand-crafted executive conclusion that MUST stay intact.');
    expect(aiLocked.lockedByUser).toBe(true);

    const aiConcepts = aiDoc.sections.find((s) => s.kind === 'key_concepts')!;
    expect(aiConcepts.bodyMd).toContain('binary heap');
    expect(aiConcepts.citations[0]).toMatchObject({
      lectureId: 'lec_algo_1',
      blockId: 'b_math',
      audioStartMs: 185_000,
    });
    // Missing enabled sections from AI output are cleanly filled
    expect(aiDoc.sections.some((s) => s.kind === 'key_decisions')).toBe(true);
    expect(aiDoc.sections.some((s) => s.kind === 'recommendations')).toBe(true);
  });

  it('extracts balanced JSON linearly and parses single-section AI regeneration cleanly', () => {
    expect(extractBalancedJsonObject('prefix {"a":"brace } inside","b":{"c":1}} suffix')).toBe(
      '{"a":"brace } inside","b":{"c":1}}',
    );
    expect(extractBalancedJsonObject('no json here')).toBeNull();

    const currentSection = {
      id: 'repsec_key_concepts_2',
      kind: 'key_concepts' as const,
      heading: 'Key Concepts',
      bodyMd: 'Old body',
      enabled: true,
      lockedByUser: true,
      citations: [],
    };
    const updated = parseAiSingleSectionJson(
      JSON.stringify({
        heading: 'Updated Key Concepts',
        bodyMd: '- **Greedy Choice**: Relax minimum-distance vertex first.',
        citations: [{ lectureRef: 'L1', timestamp: '02:00' }],
      }),
      SAMPLE_LECTURES,
      currentSection,
    )!;
    expect(updated.id).toBe('repsec_key_concepts_2');
    expect(updated.heading).toBe('Updated Key Concepts');
    expect(updated.bodyMd).toContain('Greedy Choice');
    expect(updated.lockedByUser).toBe(false);
    expect(updated.citations[0]).toMatchObject({
      lectureId: 'lec_algo_1',
      blockId: 'b_def',
      audioStartMs: 120_000,
    });

    const deterministicSingle = buildDeterministicSingleSection({
      lectures: SAMPLE_LECTURES,
      section: currentSection,
      customization: createDefaultReportCustomization('study_guide', 'en'),
    })!;
    expect(deterministicSingle.lockedByUser).toBe(false);
    expect(deterministicSingle.bodyMd).toContain('Dijkstra');
  });

  it('formats Markdown omitting hidden sections and hardens Printable HTML & Word HTML against XSS with strict CSP', () => {
    const xssDoc: StudioReportDocument = {
      id: 'rep_xss_1',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_algo_1',
      templateId: 'executive_summary',
      title: 'Report <script>alert("title")</script>',
      subtitle: 'Sub <img src=x onerror=alert(1)>',
      customization: createDefaultReportCustomization('executive_summary', 'en'),
      sections: [
        {
          id: 's1',
          kind: 'executive_overview',
          heading: 'Overview <iframe src="javascript:alert(1)"></iframe>',
          bodyMd: [
            'Intro with **bold** and `code` plus <script>evil()</script> and <img src=x onerror=alert(2)>.',
            '',
            '| Col A | Col B |',
            '| :--- | :--- |',
            '| <svg onload=alert(3)> | **Safe** cell |',
          ].join('\n'),
          enabled: true,
          lockedByUser: false,
          citations: [{ lectureId: 'lec_algo_1', lectureTitle: 'Lec 1', audioStartMs: 65_000 }],
        },
        {
          id: 's2',
          kind: 'recommendations',
          heading: 'Hidden Section',
          bodyMd: 'Should never appear in export!',
          enabled: false,
          lockedByUser: false,
          citations: [],
        },
      ],
      createdAt: 100,
      updatedAt: 200,
      sourceSignature: 'sig_1',
    };

    const md = formatReportMarkdown(xssDoc);
    expect(md).toContain('# Report <script>alert("title")</script>');
    expect(md).toContain('## Overview <iframe src="javascript:alert(1)"></iframe>');
    expect(md).toContain('Lec 1 [01:05]');
    expect(md).not.toContain('Hidden Section');
    expect(md).not.toContain('Should never appear in export!');

    const printableHtml = formatReportPrintableHtml(xssDoc);
    const wordHtml = formatReportWordHtml(xssDoc);

    for (const html of [printableHtml, wordHtml]) {
      expect(html).toContain(
        `http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"`
      );
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<img ');
      expect(html).not.toContain('<iframe');
      expect(html).not.toContain('<svg ');
      expect(html).toContain('&lt;script&gt;evil()&lt;/script&gt;');
      expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;');
      expect(html).toContain('&lt;iframe src=&quot;javascript:alert(1)&quot;&gt;&lt;/iframe&gt;');
      expect(html).toContain('&lt;svg onload=alert(3)&gt;');
      expect(html).toContain('<strong>bold</strong>');
      expect(html).toContain('<code>code</code>');
      expect(html).toContain('<table class="report-table">');
      expect(html).not.toContain('Hidden Section');
    }
    expect(wordHtml).toContain('xmlns:w="urn:schemas-microsoft-com:office:word"');

    const blocks = parseReportMarkdownBlocks(xssDoc.sections[0]!.bodyMd);
    expect(blocks.some((b) => b.kind === 'paragraph')).toBe(true);
    expect(blocks.some((b) => b.kind === 'table')).toBe(true);
  });

  it('downloads safe .md and .doc files and revokes ObjectURL after delay', () => {
    vi.useFakeTimers();
    const doc = buildDeterministicReport({
      scope: SCOPE,
      scopeTitle: '../Danger: Report?*',
      lectures: SAMPLE_LECTURES,
      templateId: 'executive_summary',
      customization: createDefaultReportCustomization('executive_summary', 'en'),
      nowMs: 1000,
    })!;

    const clickSpy = vi.fn();
    const appendSpy = vi.fn();
    const removeSpy = vi.fn();
    const fakeAnchor = {
      href: '',
      download: '',
      rel: '',
      style: { display: '' },
      click: clickSpy,
      remove: removeSpy,
      parentNode: { removeChild: removeSpy },
    };
    const origDocument = globalThis.document;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: vi.fn(() => fakeAnchor),
        body: { appendChild: appendSpy },
      },
    });
    const createUrlSpy = vi.fn(() => 'blob:report-test-url');
    const revokeUrlSpy = vi.fn();
    URL.createObjectURL = createUrlSpy;
    URL.revokeObjectURL = revokeUrlSpy;

    try {
      const mdRes = downloadReportFile(doc, 'md');
      expect(mdRes.ok).toBe(true);
      expect(mdRes.filename).toMatch(/\.md$/);
      expect(mdRes.filename).not.toContain('..');
      expect(clickSpy).toHaveBeenCalledTimes(1);

      const docRes = downloadReportFile(doc, 'doc');
      expect(docRes.ok).toBe(true);
      expect(docRes.filename).toMatch(/\.doc$/);
      expect(clickSpy).toHaveBeenCalledTimes(2);

      expect(revokeUrlSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      expect(revokeUrlSpy).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: origDocument,
      });
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('enforces HIGH-5 parser bounds and O(L) linear performance on pathological Markdown pipe runs', () => {
    // 1. Oversized > 300KB JSON rejected immediately
    const oversized = `{"title":"x","sections":[{"kind":"executive_overview","bodyMd":"${'a'.repeat(MAX_AI_JSON_CHARS + 64)}"}]}`;
    expect(extractBalancedJsonObject(oversized)).toBeNull();
    expect(
      parseAiReportJson(oversized, SAMPLE_LECTURES, SCOPE, {
        templateId: 'executive_summary',
        customization: createDefaultReportCustomization('executive_summary', 'en'),
      }),
    ).toBeNull();

    // 2. 1,000 AI sections (<300KB JSON) capped strictly to MAX_REPORT_SECTIONS (24)
    const manySections = Array.from({ length: 1_000 }, (_, i) => ({
      kind: 'custom',
      heading: `S${i}`,
      bodyMd: `B${i}`,
    }));
    const rawManySections = JSON.stringify({ title: 'Capped', sections: manySections });
    expect(rawManySections.length).toBeLessThan(MAX_AI_JSON_CHARS);
    const cappedDoc = parseAiReportJson(
      rawManySections,
      SAMPLE_LECTURES,
      SCOPE,
      {
        templateId: 'executive_summary',
        customization: createDefaultReportCustomization('executive_summary', 'en'),
      },
    );
    expect(cappedDoc).not.toBeNull();
    expect(cappedDoc!.sections.length).toBe(MAX_REPORT_SECTIONS);

    // 2b. Huge citations list inside a single section is bounded cleanly
    const manyCitationsDoc = parseAiReportJson(
      JSON.stringify({
        title: 'Cited',
        sections: [
          {
            kind: 'executive_overview',
            heading: 'Overview',
            bodyMd: 'Grounded summary',
            citations: Array.from({ length: 200 }, (_, i) => ({
              lectureRef: 'L1',
              timestamp: `00:${String(i % 60).padStart(2, '0')}`,
            })),
          },
        ],
      }),
      SAMPLE_LECTURES,
      SCOPE,
      {
        templateId: 'executive_summary',
        customization: createDefaultReportCustomization('executive_summary', 'en'),
      },
    );
    expect(manyCitationsDoc).not.toBeNull();
    expect(manyCitationsDoc!.sections[0]!.citations.length).toBeLessThanOrEqual(6);

    // 3. Pathological single-column & malformed multi-column pipe runs parse in O(L) (< 50ms)
    const singleColEvil = '| --- |\n'.repeat(2_000);
    const t0 = performance.now();
    const singleBlocks = parseReportMarkdownBlocks(singleColEvil);
    const elapsedSingle = performance.now() - t0;
    expect(elapsedSingle).toBeLessThan(50);
    expect(singleBlocks.length).toBeGreaterThan(0);

    const multiColFailedRun = `${'| --- | --- |\n'.repeat(1_500)}escaped \\| only`;
    const t1 = performance.now();
    const multiBlocks = parseReportMarkdownBlocks(multiColFailedRun);
    const elapsedMulti = performance.now() - t1;
    expect(elapsedMulti).toBeLessThan(50);
    expect(multiBlocks.length).toBeGreaterThan(0);

    // 4. Valid GFM table immediately after a pipe-containing prose line still parses cleanly
    const proseThenTable = [
      'Use a | b notation for bitwise OR.',
      '| Algorithm | Time |',
      '| :--- | :--- |',
      '| Dijkstra | O((V+E) log V) |',
    ].join('\n');
    const mixedBlocks = parseReportMarkdownBlocks(proseThenTable);
    expect(mixedBlocks.map((b) => b.kind)).toEqual(['paragraph', 'table']);
  });

  it('handles LOW-4 Unicode İ think-block stripping without index drift and strict parseClockMs validation', () => {
    // U+0130 (İ) expands 1->2 code units under .toLowerCase(); ASCII matching must not drift!
    const rawWithTurkishI =
      '\u0130stanbul <THINK>internal reasoning with {braces}</ThInK> {"heading":"Exact","bodyMd":"Intact JSON","citations":[{"lectureRef":"L1","timestamp":"02:00"}]}';
    const extracted = extractBalancedJsonObject(rawWithTurkishI);
    expect(extracted).toBe(
      '{"heading":"Exact","bodyMd":"Intact JSON","citations":[{"lectureRef":"L1","timestamp":"02:00"}]}',
    );

    const baseSection = {
      id: 'repsec_key_concepts_1',
      kind: 'key_concepts' as const,
      heading: 'Key Concepts',
      bodyMd: 'Old',
      enabled: true,
      lockedByUser: false,
      citations: [],
    };
    const parsedValid = parseAiSingleSectionJson(rawWithTurkishI, SAMPLE_LECTURES, baseSection)!;
    expect(parsedValid.heading).toBe('Exact');
    expect(parsedValid.citations[0]!.audioStartMs).toBe(120_000);

    // Malformed timestamps must NOT parse via loose Number() coercions
    const badTimestamps = ['', ' ', ':', '0x10:00', '1e2:00', '1.5:00', '01:60', '01: 05', '-1:00'];
    for (const badTs of badTimestamps) {
      const res = parseAiSingleSectionJson(
        JSON.stringify({
          heading: 'Test',
          bodyMd: 'Body',
          citations: [{ lectureRef: 'L1', timestamp: badTs }],
        }),
        SAMPLE_LECTURES,
        baseSection,
      )!;
      expect(res.citations[0]!.audioStartMs).toBeNull();
      expect(res.citations[0]!.blockId).toBeNull();
    }
  });

  it('merges concurrent report locks and single-section regeneration safely (MEDIUM-2 helpers)', () => {
    const base = buildDeterministicReport({
      scope: SCOPE,
      scopeTitle: 'Shortest Paths',
      lectures: SAMPLE_LECTURES,
      templateId: 'executive_summary',
      customization: createDefaultReportCustomization('executive_summary', 'en'),
      nowMs: 1_000,
    })!;

    // Latest has a newly locked section (section 1) + concurrent title/subtitle/order edits
    const latest: StudioReportDocument = {
      ...base,
      title: 'User Edited Title',
      subtitle: 'User Edited Subtitle',
      sections: [
        {
          ...base.sections[1]!,
          heading: 'Locked Concepts',
          bodyMd: 'Hand-written concepts',
          lockedByUser: true,
        },
        { ...base.sections[0]!, bodyMd: 'Concurrently edited overview', enabled: false },
        ...base.sections.slice(2),
      ],
      updatedAt: 2_000,
    };

    // 1. Full regen merge preserves newly locked section verbatim
    const freshFull: StudioReportDocument = {
      ...base,
      title: 'Fresh AI Title',
      sections: base.sections.map((s) => ({ ...s, bodyMd: `Fresh ${s.kind}`, lockedByUser: false })),
      updatedAt: 2_500,
    };
    const mergedFull = mergeReportDocWithLatestLocks(freshFull, latest);
    const preservedLocked = mergedFull.sections.find((s) => s.kind === 'key_concepts')!;
    expect(preservedLocked.heading).toBe('Locked Concepts');
    expect(preservedLocked.bodyMd).toBe('Hand-written concepts');
    expect(preservedLocked.lockedByUser).toBe(true);
    const refreshedOverview = mergedFull.sections.find((s) => s.kind === 'executive_overview')!;
    expect(refreshedOverview.bodyMd).toBe('Fresh executive_overview');

    // 2. Single-section regen on UNLOCKED section preserves latest title, subtitle, order, enabled, and other sections
    const targetId = base.sections[0]!.id;
    const staleSingleRegen: StudioReportDocument = {
      ...base,
      title: 'Stale Title',
      subtitle: 'Stale Sub',
      sections: base.sections.map((s) =>
        s.id === targetId ? { ...s, heading: 'Regen Overview', bodyMd: 'Fresh single body' } : s,
      ),
      updatedAt: 2_600,
    };
    const mergedSingle = mergeRegeneratedSectionIntoLatest(latest, staleSingleRegen, targetId);
    expect(mergedSingle.title).toBe('User Edited Title');
    expect(mergedSingle.subtitle).toBe('User Edited Subtitle');
    expect(mergedSingle.sections[0]!.heading).toBe('Locked Concepts');
    expect(mergedSingle.sections[1]!.id).toBe(targetId);
    expect(mergedSingle.sections[1]!.bodyMd).toBe('Fresh single body');
    expect(mergedSingle.sections[1]!.enabled).toBe(false);

    // 3. Single-section regen refuses to overwrite if target became locked in latest
    const lockedTargetId = base.sections[1]!.id;
    const staleOverwriteLocked: StudioReportDocument = {
      ...base,
      sections: base.sections.map((s) =>
        s.id === lockedTargetId ? { ...s, bodyMd: 'Should NOT overwrite locked!' } : s,
      ),
      updatedAt: 2_700,
    };
    const refused = mergeRegeneratedSectionIntoLatest(latest, staleOverwriteLocked, lockedTargetId);
    expect(refused).toBe(latest);
    expect(refused.sections[0]!.bodyMd).toBe('Hand-written concepts');
  });
});
