// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PcNotebookStore } from '../bridge-client/live-browser/pcStorage';
import {
  buildTutorMessages,
  buildTutorRequest,
  isVisualEditRequest,
  parseFormattedAnswerSegments,
  parseFormattedInlines,
  runLiveLectureQaTurn,
  type TutorChatMessage,
} from '../bridge-client/live-browser/pcTutorChat';
import type { QaTurn } from '../bridge-client/transport';
import type { NoteBlock } from '../bridge-client/types';
import { privateNoteKey, setPrivateNote } from '../shared/notePrivacy';
import { clearAskSuggestions, setAskSuggestions } from '../shared/askSuggestionsStore';
import { LectureAssistantPanel } from './LectureAssistantPanel';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, val: string) => {
      map.set(key, val);
    },
  };
}

function makeBlock(overrides: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'type' | 'contentMd'>): NoteBlock {
  return {
    lectureId: 'lec_vis',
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

function mountPanel(props: Partial<Parameters<typeof LectureAssistantPanel>[0]> = {}): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <LectureAssistantPanel
        lectureId="lec_vis"
        isCapturing={false}
        turns={props.turns ?? []}
        onAskQuestion={props.onAskQuestion ?? vi.fn().mockResolvedValue([])}
        onClearChat={props.onClearChat ?? vi.fn()}
        onUndoEdit={props.onUndoEdit}
        onSelectCitation={props.onSelectCitation}
        lecture={props.lecture}
        blocks={props.blocks}
        studyRecapEnabled={props.studyRecapEnabled}
        onBuildStudyRecap={props.onBuildStudyRecap}
        studyRecapBuilding={props.studyRecapBuilding}
      />,
    );
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  // Private-note state lives in localStorage and would otherwise leak into the
  // next test, making these cases pass or fail depending on execution order.
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('pcTutorChat — rich answer segment & inline parsing', () => {
  it('parses GFM pipe tables, fenced svg/chart visuals, and preserves regular code blocks', () => {
    const answer = [
      '## Comparison Overview',
      'Summary of ==[blue]key algorithms==:',
      '| Algorithm | Time | Optimal |',
      '| :--- | :---: | ---: |',
      '| BFS | $O(V + E)$ | ==Yes== |',
      '| A* | $O(b^d)$ | Conditional |',
      'Trailing prose with $|x| = 5$ is not a table row.',
      '',
      '```svg',
      '<svg viewBox="0 0 200 100"><title>A* Graph</title><circle cx="40" cy="50" r="14" /></svg>',
      '```',
      '',
      '```chart',
      '{"chartType":"bar","title":"Expanded Nodes","labels":["BFS","A*"],"series":[{"name":"Nodes","values":[42,12]}]}',
      '```',
      '',
      '```python',
      'def heuristic(n): return abs(n - goal)',
      '```',
    ].join('\n');

    const segments = parseFormattedAnswerSegments(answer);

    expect(segments[0]).toMatchObject({
      kind: 'heading',
      level: 2,
      rawText: 'Comparison Overview',
    });
    expect(segments[1]).toMatchObject({
      kind: 'paragraph',
      rawText: 'Summary of ==[blue]key algorithms==:',
    });

    const tableSeg = segments.find((s) => s.kind === 'table');
    expect(tableSeg).toBeDefined();
    if (tableSeg?.kind === 'table') {
      expect(tableSeg.table.headers).toEqual(['Algorithm', 'Time', 'Optimal']);
      expect(tableSeg.table.alignments).toEqual(['left', 'center', 'right']);
      expect(tableSeg.table.rows).toEqual([
        ['BFS', '$O(V + E)$', '==Yes=='],
        ['A*', '$O(b^d)$', 'Conditional'],
      ]);
    }

    const trailingPara = segments.find(
      (s) => s.kind === 'paragraph' && s.rawText?.includes('$|x| = 5$'),
    );
    expect(trailingPara).toBeDefined();

    const visuals = segments.filter((s) => s.kind === 'visual');
    expect(visuals).toHaveLength(2);
    expect(visuals[0]).toMatchObject({
      kind: 'visual',
      visualKind: 'svg',
    });
    expect(visuals[1]).toMatchObject({
      kind: 'visual',
      visualKind: 'chart',
    });

    const codeSeg = segments.find((s) => s.kind === 'code');
    expect(codeSeg).toEqual({
      kind: 'code',
      language: 'python',
      code: 'def heuristic(n): return abs(n - goal)',
    });
  });

  it('upgrades parseFormattedInlines for italic, highlight colors, strikethrough, and underline while preserving bold/code/math', () => {
    const inlines = parseFormattedInlines(
      '**bold** *italic* ==amber== ==[green]ok== ~~old~~ <u>under</u> `code` $x^2$',
    );
    expect(inlines).toContainEqual({ kind: 'strong', value: 'bold' });
    expect(inlines).toContainEqual({ kind: 'em', value: 'italic' });
    expect(inlines).toContainEqual({ kind: 'highlight', value: 'amber', color: 'amber' });
    expect(inlines).toContainEqual({ kind: 'highlight', value: 'ok', color: 'green' });
    expect(inlines).toContainEqual({ kind: 'strike', value: 'old' });
    expect(inlines).toContainEqual({ kind: 'underline', value: 'under' });
    expect(inlines).toContainEqual({ kind: 'code', value: 'code' });
    expect(inlines).toContainEqual({ kind: 'math', tex: 'x^2', display: false });
  });

  it('enforces O(n) inline math currency guards, bold-with-asterisk, and linear ReDoS timing (<20ms) in parseFormattedInlines', () => {
    // Bold with single * and guarded italic
    expect(parseFormattedInlines('Use **A* Search** for 2 * x * y')).toEqual([
      { kind: 'text', value: 'Use ' },
      { kind: 'strong', value: 'A* Search' },
      { kind: 'text', value: ' for 2 * x * y' },
    ]);

    // Currency ranges must NOT parse as math
    for (const currency of ['$5 đến $10', '$5-$10', '5$–10$']) {
      const tokens = parseFormattedInlines(currency);
      expect(tokens.some((t) => t.kind === 'math'), currency).toBe(false);
    }

    // Currency followed by valid inline math parses ONLY the math span
    expect(parseFormattedInlines('Giá $5 ($x$)')).toContainEqual({
      kind: 'math',
      tex: 'x',
      display: false,
    });
    expect(parseFormattedInlines('Giá ($5) + ($x$)')).toContainEqual({
      kind: 'math',
      tex: 'x',
      display: false,
    });

    // Valid numeric-leading & escaped-backslash math spans DO parse
    for (const [src, tex] of [
      ['$5(x+1)$', '5(x+1)'],
      ['$100 (x)$', '100 (x)'],
      ['$5 m/s$', '5 m/s'],
      ['$a\\\\$', 'a\\\\'],
      ['\\(O(\\log n)\\)', 'O(\\log n)'],
    ] as const) {
      expect(parseFormattedInlines(src), src).toEqual([{ kind: 'math', tex, display: false }]);
    }

    // Strict O(n) linear ReDoS timing on pathological inputs (< 20ms)
    const stress = `${'\\(a'.repeat(5_000)}${'$5 '.repeat(5_000)}${'**a '.repeat(5_000)}${'*b '.repeat(5_000)}`;
    const t0 = performance.now();
    const out = parseFormattedInlines(stress);
    const elapsed = performance.now() - t0;
    expect(out.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(20);
  });

  it('parses and renders nested mixed Q&A lists, ol.start, #### headings, • bullets, and --- dividers without splitting <ol>', () => {
    const answer = [
      '#### Step-by-Step Plan',
      '3. First numbered step',
      '  - Indented bullet detail',
      '    - Deeper detail',
      '4. Second numbered step',
      '  1. Nested sub-step A',
      '  2. Nested sub-step B',
      '---',
      '• Unicode bullet top',
      '  - Nested under unicode bullet',
    ].join('\n');

    const segments = parseFormattedAnswerSegments(answer);
    expect(segments[0]).toMatchObject({ kind: 'heading', level: 3, rawText: 'Step-by-Step Plan' });
    expect(segments[1]?.kind).toBe('numbered');
    if (segments[1]?.kind === 'numbered') {
      expect(segments[1].rawItems).toEqual(['First numbered step', 'Second numbered step']);
      expect(segments[1].items).toHaveLength(2);
      expect(segments[1].tree?.explicitStart).toBe(3);
      expect(segments[1].tree?.items[0]!.children[0]!.kind).toBe('bullet');
      expect(segments[1].tree?.items[0]!.children[0]!.items[0]!.children[0]!.items[0]!.text).toBe(
        'Deeper detail',
      );
      expect(segments[1].tree?.items[1]!.children[0]!.kind).toBe('numbered');
    }
    expect(segments[2]).toEqual({ kind: 'divider' });
    expect(segments[3]?.kind).toBe('bullets');
    if (segments[3]?.kind === 'bullets') {
      expect(segments[3].rawItems).toEqual(['Unicode bullet top']);
      expect(segments[3].tree?.items[0]!.children[0]!.items[0]!.text).toBe(
        'Nested under unicode bullet',
      );
    }

    const turns: QaTurn[] = [
      { id: 'u1', lectureId: 'lec_vis', role: 'user', contentMd: 'Outline steps', createdAt: 1 },
      { id: 'a1', lectureId: 'lec_vis', role: 'assistant', contentMd: answer, createdAt: 2 },
    ];
    const el = mountPanel({ turns });

    expect(el.querySelector('h4')?.textContent).toBe('Step-by-Step Plan');
    expect(el.querySelector('hr')).not.toBeNull();

    // Top-level <ol> is NOT split by indented sub-bullets and respects start="3"
    const topOl = el.querySelector('div[data-lecture-content="true"] > ol') as HTMLOListElement | null;
    expect(topOl).not.toBeNull();
    expect(topOl!.getAttribute('start')).toBe('3');
    expect(topOl!.style.listStyleType).toBe('decimal');

    const topLis = Array.from(topOl!.children).filter((n) => n.tagName === 'LI');
    expect(topLis).toHaveLength(2);

    const nestedUl = topLis[0]!.querySelector('ul') as HTMLUListElement | null;
    expect(nestedUl).not.toBeNull();
    expect(nestedUl!.style.listStyleType).toBe('circle');
    const deeperUl = nestedUl!.querySelector('ul') as HTMLUListElement | null;
    expect(deeperUl).not.toBeNull();
    expect(deeperUl!.style.listStyleType).toBe('square');

    const nestedOl = topLis[1]!.querySelector('ol') as HTMLOListElement | null;
    expect(nestedOl).not.toBeNull();
    expect(nestedOl!.style.listStyleType).toBe('lower-alpha');
    expect(nestedOl!.querySelectorAll('li')).toHaveLength(2);

    const topUl = el.querySelector('div[data-lecture-content="true"] > ul') as HTMLUListElement | null;
    expect(topUl).not.toBeNull();
    expect(topUl!.style.listStyleType).toBe('disc');
    expect(topUl!.querySelector('ul')?.style.listStyleType).toBe('circle');
  });
});

describe('LectureAssistantPanel — rich visuals, tables, inline formatting & dynamic suggestions', () => {
  it('shows zero hardcoded starters when empty and submits up to 2 dynamic Deep Summary suggestions on click', async () => {
    clearAskSuggestions('lec_vis');
    const onAskQuestion = vi.fn().mockResolvedValue([]);
    const el = mountPanel({ turns: [], onAskQuestion });

    expect(el.textContent).not.toContain('Create visual summary');
    expect(el.querySelectorAll('[data-testid="ask-dynamic-suggestion"]')).toHaveLength(0);

    act(() => {
      setAskSuggestions('lec_vis', [
        'Compare BFS and Dijkstra complexity',
        'Trace the relaxation loop step by step',
        'Third extra suggestion must be capped',
      ]);
    });

    const suggestionBtns = Array.from(
      el.querySelectorAll<HTMLButtonElement>('[data-testid="ask-dynamic-suggestion"]'),
    );
    expect(suggestionBtns).toHaveLength(2);
    expect(suggestionBtns[0]?.textContent?.trim()).toBe('Compare BFS and Dijkstra complexity');

    await act(async () => {
      suggestionBtns[0]!.click();
    });

    expect(onAskQuestion).toHaveBeenCalledTimes(1);
    expect(onAskQuestion.mock.calls[0]?.[0]).toBe('lec_vis');
    expect(onAskQuestion.mock.calls[0]?.[1]).toBe('Compare BFS and Dijkstra complexity');
    clearAskSuggestions('lec_vis');
  });

  it('renders highlights, italic, strike, underline, tables with math, sanitized scoped SVGs, chart SVGs, and safe malformed fallback', async () => {
    const maliciousSvg1 = [
      '<svg viewBox="0 0 240 120" onload="alert(1)">',
      '<title>Path Graph 1</title>',
      '<defs><marker id="arrow" markerWidth="10" markerHeight="10"><path d="M0,0 L10,5 L0,10 Z" /></marker></defs>',
      '<script>window.__xss = true;</script>',
      '<line x1="20" y1="60" x2="180" y2="60" stroke="#2563eb" marker-end="url(#arrow)" />',
      '</svg>',
    ].join('');

    const svg2WithSameMarkerId = [
      '<svg viewBox="0 0 240 120">',
      '<title>Path Graph 2</title>',
      '<defs><marker id="arrow" markerWidth="10" markerHeight="10"><path d="M0,0 L10,5 L0,10 Z" /></marker></defs>',
      '<line x1="20" y1="60" x2="180" y2="60" stroke="#059669" marker-end="url(#arrow)" />',
      '</svg>',
    ].join('');

    const chartJson = JSON.stringify({
      chartType: 'bar',
      title: 'Nodes Expanded',
      labels: ['BFS', 'A*'],
      series: [{ name: 'Count', values: [40, 10] }],
    });

    const richAnswer = [
      'Key finding: ==admissible heuristic==, ==[blue]optimal path==, *italic*, ~~obsolete~~, <u>core rule</u>, \\(O(\\log n)\\), and [bad](javascript:alert(1)).',
      '',
      '| Method | Cost | Note |',
      '| :--- | :---: | ---: |',
      '| A* | $f(n)=g(n)+h(n)$ | ==[green]Best== |',
      '',
      '```svg',
      maliciousSvg1,
      '```',
      '',
      '```svg',
      svg2WithSameMarkerId,
      '```',
      '',
      '```chart',
      chartJson,
      '```',
      '',
      '```chart',
      '{ broken chart json',
      '```',
    ].join('\n');

    const turns: QaTurn[] = [
      {
        id: 't_u1',
        lectureId: 'lec_vis',
        role: 'user',
        contentMd: 'Show me a visual comparison',
        createdAt: 1,
      },
      {
        id: 't_a1',
        lectureId: 'lec_vis',
        role: 'assistant',
        contentMd: richAnswer,
        createdAt: 2,
      },
    ];

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const el = mountPanel({ turns });

    // Rich inline formatting (including \(...\) inline math compatibility)
    const marks = el.querySelectorAll('mark.vn-hl');
    expect(marks.length).toBeGreaterThanOrEqual(3);
    expect(el.querySelector('mark.vn-hl[data-hl-color="amber"]')?.textContent).toBe(
      'admissible heuristic',
    );
    expect(el.querySelector('mark.vn-hl[data-hl-color="blue"]')?.textContent).toBe('optimal path');
    expect(el.querySelector('em')?.textContent).toBe('italic');
    expect(el.querySelector('s')?.textContent).toBe('obsolete');
    expect(el.querySelector('u')?.textContent).toBe('core rule');
    expect(el.querySelector('p .katex')).not.toBeNull();
    expect(el.querySelector('a[href^="javascript:"]')).toBeNull();

    // Responsive GFM table with alignments, KaTeX math, and colored highlight inside cells
    const table = el.querySelector('table');
    expect(table).not.toBeNull();
    const headerCells = table!.querySelectorAll<HTMLTableCellElement>('thead th');
    expect(headerCells).toHaveLength(3);
    expect(headerCells[0]!.style.textAlign).toBe('left');
    expect(headerCells[1]!.style.textAlign).toBe('center');
    expect(headerCells[2]!.style.textAlign).toBe('right');
    expect(table!.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(table!.querySelector('tbody .katex')).not.toBeNull();
    expect(table!.querySelector('tbody mark.vn-hl[data-hl-color="green"]')?.textContent).toBe(
      'Best',
    );

    // Sanitized SVG diagrams: no <script>, no onload, and distinct scoped #arrow marker IDs
    expect(el.querySelector('script')).toBeNull();
    const svgStages = el.querySelectorAll('[data-qa-visual="svg"] svg');
    expect(svgStages).toHaveLength(2);
    expect(svgStages[0]!.hasAttribute('onload')).toBe(false);
    const markerId1 = svgStages[0]!.querySelector('marker')?.getAttribute('id');
    const markerId2 = svgStages[1]!.querySelector('marker')?.getAttribute('id');
    expect(markerId1).toBeTruthy();
    expect(markerId2).toBeTruthy();
    expect(markerId1).not.toBe(markerId2);

    // Deterministic Chart SVG rendered
    const chartStages = el.querySelectorAll('[data-qa-visual="chart"] svg');
    expect(chartStages).toHaveLength(1);
    expect(chartStages[0]!.querySelectorAll('rect').length).toBeGreaterThanOrEqual(2);
    expect(el.textContent).toContain('Nodes Expanded');

    // Copy source button copies raw visual source
    const copyBtns = Array.from(el.querySelectorAll<HTMLButtonElement>('button[aria-label="Copy source"]'));
    expect(copyBtns.length).toBeGreaterThanOrEqual(3);
    await act(async () => {
      copyBtns[0]!.click();
    });
    expect(writeText).toHaveBeenCalledWith(maliciousSvg1);
    expect(copyBtns[0]!.textContent).toContain('Copied');

    // Malformed chart JSON degrades safely to fallback + raw source without throwing
    expect(el.textContent).toContain('Could not preview this visual.');
    expect(el.textContent).toContain('{ broken chart json');
  });

  it('offers one-tap meeting copies that build their text from the current notes', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const blocks: NoteBlock[] = [
      makeBlock({ id: 'd1', type: 'h2', contentMd: '## Đã chốt' }),
      makeBlock({ id: 'd2', type: 'bullet', contentMd: '- [02:15] Chốt ngân sách 120 triệu' }),
      makeBlock({ id: 'd3', type: 'h2', contentMd: '## Việc cần làm' }),
      makeBlock({ id: 'd4', type: 'bullet', contentMd: '- [05:10] Lan gửi báo giá trước 20/9' }),
      makeBlock({ id: 'd5', type: 'h2', contentMd: '## Cần làm rõ thêm' }),
      makeBlock({ id: 'd6', type: 'bullet', contentMd: '- [08:00] Để sau xem lại phần nhân sự' }),
    ];
    const el = mountPanel({
      lecture: {
        id: 'lec_vis',
        courseId: 'c1',
        title: 'Họp kế hoạch quý 3',
        startedAt: 1,
        endedAt: 2,
        durationMs: 1000,
        audioPath: '',
        status: 'COMPLETED',
      },
      blocks,
    });

    const group = el.querySelector('[data-testid="meeting-quick-copies"]');
    expect(group).not.toBeNull();
    const buttons = Array.from(group!.querySelectorAll('button'));
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Copy recap for chat',
      'Copy client email',
      'Copy task list',
    ]);

    await act(async () => {
      buttons[0]!.click();
    });
    const recap = writeText.mock.calls[0]![0] as string;
    expect(recap).toContain('Họp kế hoạch quý 3');
    expect(recap).toContain('Chốt ngân sách 120 triệu');
    expect(recap).toContain('Cần làm rõ:');
    expect(buttons[0]!.textContent).toContain('Copied');

    await act(async () => {
      buttons[1]!.click();
    });
    expect(writeText.mock.calls[1]![0]).toContain('Kính gửi Anh/Chị');

    await act(async () => {
      buttons[2]!.click();
    });
    expect(writeText.mock.calls[2]![0]).toContain('- [ ] Lan gửi báo giá trước 20/9');
  });

  it('keeps the copy row to one line so it cannot squeeze the transcript', () => {
    const blocks = [
      makeBlock({ id: 'r1', type: 'h2', contentMd: '## Đã chốt' }),
      makeBlock({ id: 'r2', type: 'bullet', contentMd: '- Chốt ngân sách 120 triệu' }),
    ];
    const el = mountPanel({
      lecture: {
        id: 'lec_row',
        courseId: 'c1',
        title: 'Họp kế hoạch quý 3',
        startedAt: 1,
        endedAt: 2,
        durationMs: 1000,
        audioPath: '',
        status: 'COMPLETED',
      },
      blocks,
    });

    const group = el.querySelector('[data-testid="meeting-quick-copies"]') as HTMLElement;
    expect(group).not.toBeNull();
    // Three stacked buttons once took 162px out of a 1280x800 dialog. The copies
    // are a single row now, and the block cannot be shrunk by the flex column.
    expect(group.className).toMatch(/shrink-0/);
    expect(group.className).toMatch(/pt-2\.5/);
    expect(group.getAttribute('style')).toContain('border-top');
    const row = group.querySelector('div');
    expect(row?.className).toMatch(/grid-cols-3/);
    expect(group.querySelectorAll('button')).toHaveLength(3);
    // Short labels keep three buttons on one line at 390px; the full text stays
    // in the accessible name.
    for (const button of Array.from(group.querySelectorAll('button'))) {
      expect(button.textContent?.trim()).toMatch(/^(Chat|Email|Tasks|Copied)$/);
      expect(button.getAttribute('aria-label')).toMatch(/^Copy /);
    }
  });
  it('hides the meeting copies when a session has no notes yet', () => {
    const el = mountPanel({ lecture: null, blocks: [] });
    expect(el.querySelector('[data-testid="meeting-quick-copies"]')).toBeNull();
  });
  it('keeps private blocks and private headings out of every one-tap copy', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    // `p_heading` is a private heading: if only its prose were filtered, the heading
    // would still open a bucket and the leak would move rather than close.
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'pub_h', type: 'h2', contentMd: '## Đã chốt' }),
      makeBlock({ id: 'pub_body', type: 'bullet', contentMd: '- [02:15] Chốt ngân sách 120 triệu' }),
      makeBlock({ id: 'p_heading', type: 'h2', contentMd: '## Việc cần làm' }),
      makeBlock({ id: 'p_body', type: 'bullet', contentMd: '- [05:10] Lan báo giá nội bộ 95 triệu' }),
      makeBlock({ id: 'p_old', type: 'bullet', contentMd: '- Ghi chú riêng cũ', supersededBy: 'p_new' }),
      makeBlock({ id: 'p_new', type: 'bullet', contentMd: '- Ghi chú riêng đã đổi tên' }),
    ];
    await act(async () => {
      await setPrivateNote('lec_vis', 'p_heading', true);
      await setPrivateNote('lec_vis', 'p_body', true);
      await setPrivateNote('lec_vis', 'p_old', true);
    });

    const el = mountPanel({
      lecture: {
        id: 'lec_vis', courseId: 'c1', title: 'Họp kế hoạch quý 3',
        startedAt: 1, endedAt: 2, durationMs: 1000, audioPath: '', status: 'COMPLETED',
      },
      blocks,
    });

    const buttons = Array.from(
      el.querySelector('[data-testid="meeting-quick-copies"]')!.querySelectorAll('button'),
    );
    for (const index of [0, 1, 2]) {
      writeText.mockClear();
      await act(async () => buttons[index]!.click());
      const copied = writeText.mock.calls[0]?.[0] as string;
      expect(copied, `copy ${index}`).not.toContain('nội bộ');
      expect(copied, `copy ${index}`).not.toContain('Ghi chú riêng');
      expect(copied, `copy ${index}`).not.toContain('95 triệu');
    }
    // The public decision still reaches the recap, so filtering did not gut the copy.
    writeText.mockClear();
    await act(async () => buttons[0]!.click());
    expect(writeText.mock.calls[0]?.[0]).toContain('Chốt ngân sách 120 triệu');
  });

  it('fails closed and disables the copies when private notes cannot be read', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    // An unparsable snapshot is the `unavailable` path: the panel cannot know which
    // blocks are private, so it must refuse to copy instead of assuming none are.
    window.localStorage.setItem(privateNoteKey('lec_vis'), '{"wrong":true}');

    const blocks: NoteBlock[] = [
      makeBlock({ id: 'u_h', type: 'h2', contentMd: '## Đã chốt' }),
      makeBlock({ id: 'u_b', type: 'bullet', contentMd: '- Chốt ngân sách 120 triệu' }),
    ];
    const el = mountPanel({
      lecture: {
        id: 'lec_vis', courseId: 'c1', title: 'Họp kế hoạch quý 3',
        startedAt: 1, endedAt: 2, durationMs: 1000, audioPath: '', status: 'COMPLETED',
      },
      blocks,
    });

    const group = el.querySelector('[data-testid="meeting-quick-copies"]') as HTMLElement;
    const buttons = Array.from(group.querySelectorAll('button'));
    expect(buttons).toHaveLength(3);
    for (const button of buttons) expect(button.disabled).toBe(true);
    expect(group.textContent).toContain('Copies are off until private notes can be checked');
    expect(writeText).not.toHaveBeenCalled();
  });

  it('does not show a copy bar when every meeting note in the session is private', async () => {
    // Both the heading and its prose are private, so the filtered digest has no
    // section at all - the bar must disappear rather than offer an empty recap.
    await act(async () => {
      await setPrivateNote('lec_vis', 'only_h', true);
      await setPrivateNote('lec_vis', 'only_b', true);
    });
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'only_h', type: 'h2', contentMd: '## Đã chốt' }),
      makeBlock({ id: 'only_b', type: 'bullet', contentMd: '- Chốt ngân sách 120 triệu' }),
    ];
    const el = mountPanel({
      lecture: {
        id: 'lec_vis', courseId: 'c1', title: 'Họp', startedAt: 1, endedAt: 2,
        durationMs: 1000, audioPath: '', status: 'COMPLETED',
      },
      blocks,
    });
    expect(el.querySelector('[data-testid="meeting-quick-copies"]')).toBeNull();
  });
});

describe('LectureAssistantPanel — post-lecture study recap (issue #53)', () => {
  const completedLecture = {
    id: 'lec_vis',
    courseId: 'c1',
    title: 'Toán rời rạc',
    startedAt: 1,
    endedAt: 2,
    durationMs: 1000,
    audioPath: '',
    status: 'COMPLETED' as const,
  };

  const blocks = [makeBlock({ id: 'b1', type: 'paragraph', contentMd: 'nội dung' })];
  const trigger = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');

  it('hides the actions button while the session is still recording', () => {
    const el = mountPanel({
      lecture: { ...completedLecture, status: 'RECORDING' },
      blocks,
      studyRecapEnabled: true,
      onBuildStudyRecap: vi.fn(),
    });
    expect(trigger(el)).toBeNull();
  });

  it('builds the recap from the actions menu next to the input with a >=44px touch target', async () => {
    const buildFn = vi.fn().mockResolvedValue([]);
    const el = mountPanel({ lecture: completedLecture, blocks, studyRecapEnabled: true, onBuildStudyRecap: buildFn });
    await act(async () => {
      trigger(el)!.click();
    });
    const item = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Build study recap'),
    );
    expect(item?.className).toContain('min-h-[44px]');
    await act(async () => {
      item!.click();
    });
    expect(buildFn).toHaveBeenCalledWith('lec_vis');
  });

  it('re-checks private notes at copy time and falls back to lectureId when lecture metadata is null', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    const meetingBlocks: NoteBlock[] = [
      makeBlock({ id: 'h1', type: 'h2', contentMd: '## Đã chốt' }),
      makeBlock({ id: 'pub1', type: 'bullet', contentMd: '- Chốt phương án công khai' }),
      makeBlock({ id: 'priv1', type: 'bullet', contentMd: '- Ghi chú riêng chưa re-render' }),
    ];

    const el = mountPanel({ lecture: null, blocks: meetingBlocks });
    const copyChat = el.querySelector<HTMLButtonElement>(
      '[data-testid="meeting-quick-copies"] button[aria-label="Copy recap for chat"]',
    );
    expect(copyChat).not.toBeNull();

    // Mutate localStorage directly right before clicking (simulating same-tick privacy toggle before React re-renders)
    window.localStorage.setItem(
      privateNoteKey('lec_vis'),
      JSON.stringify({ marked: ['priv1'], publicIds: [] }),
    );
    await act(async () => {
      copyChat!.click();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]?.[0] as string;
    expect(copied).toContain('Chốt phương án công khai');
    expect(copied).not.toContain('Ghi chú riêng');
  });
});

describe('pcTutorChat — whole-note visual protection & targeted visual edit validation', () => {
  const smallSvg = '<svg viewBox="0 0 180 90"><title>A* Graph</title><circle cx="40" cy="45" r="14" /></svg>';
  const smallChart = JSON.stringify({
    chartType: 'bar',
    title: 'Costs',
    labels: ['A', 'B'],
    series: [{ name: 'g', values: [3, 5] }],
  });

  it('detects explicit visual edit requests accurately without false positives on whole-note transforms', () => {
    expect(isVisualEditRequest('Cập nhật sơ đồ SVG để thêm cạnh A->G')).toBe(true);
    expect(isVisualEditRequest('Chỉnh sửa biểu đồ so sánh thuật toán')).toBe(true);
    expect(isVisualEditRequest('Redraw the diagram with step labels')).toBe(true);
    expect(isVisualEditRequest('Update the chart values for Q3')).toBe(true);
    expect(isVisualEditRequest('Sửa hình vẽ kiến trúc hệ thống')).toBe(true);

    expect(isVisualEditRequest('Translate to Vietnamese')).toBe(false);
    expect(
      isVisualEditRequest(
        'Dịch toàn bộ bài ghi chú sang tiếng Việt tự nhiên, giữ nguyên công thức và thuật ngữ chuyên ngành.',
      ),
    ).toBe(false);
    expect(isVisualEditRequest('Make notes concise')).toBe(false);
    expect(isVisualEditRequest('Explain the key points covered in this session')).toBe(false);
  });

  it('stubs all svg/chart blocks as read-only on whole-note transform and rejects any LLM mutation targeting them', async () => {
    const storage = createMemoryStorage();
    const store = new PcNotebookStore({ storage });
    store.saveCourse({ title: 'AI Search', colorHex: '#2563EB', glossaryHint: 'A* search' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'A* Lecture');
    store.updateLecture(lecture.id, { status: 'COMPLETED', durationMs: 120_000 });

    expect(smallSvg.length).toBeLessThan(200);
    expect(smallChart.length).toBeLessThan(200);

    store.setBlocks(lecture.id, [
      makeBlock({ id: 'blk_text', lectureId: lecture.id, sortKey: 'a0001', type: 'paragraph', contentMd: 'A* expands nodes by lowest f(n) value.' }),
      makeBlock({ id: 'blk_svg', lectureId: lecture.id, sortKey: 'a0002', type: 'code', codeLang: 'svg', contentMd: smallSvg }),
      makeBlock({ id: 'blk_chart', lectureId: lecture.id, sortKey: 'a0003', type: 'code', codeLang: 'chart', contentMd: smallChart }),
    ]);

    // Verify buildTutorRequest stubs BOTH small visuals and keeps buildTutorMessages backward-compatible
    const req = buildTutorRequest({
      courseTitle: 'AI Search',
      glossaryHint: 'A* search',
      lectureTitle: lecture.title,
      lectureStatus: lecture.status,
      blocks: store.getBlocks(lecture.id),
      recentTranscripts: [],
      priorTurns: [],
      question: 'Translate to Vietnamese',
    });
    expect(req.readOnlyVisualIds.has('blk_svg')).toBe(true);
    expect(req.readOnlyVisualIds.has('blk_chart')).toBe(true);
    expect(req.messages[0]!.content).toContain('[Visual (svg, read-only): A* Graph]');
    expect(req.messages[0]!.content).toContain('[Visual (chart, read-only): Costs]');
    expect(req.messages[0]!.content).not.toContain('<circle cx=');
    expect(
      buildTutorMessages({
        courseTitle: 'AI Search',
        glossaryHint: 'A* search',
        lectureTitle: lecture.title,
        lectureStatus: lecture.status,
        blocks: store.getBlocks(lecture.id),
        recentTranscripts: [],
        priorTurns: [],
        question: 'Translate to Vietnamese',
      }),
    ).toEqual(req.messages);

    // Run full QA turn where a misbehaving LLM tries to overwrite, append_lines, and retract the read-only visuals
    let capturedPrompt = '';
    await runLiveLectureQaTurn({
      store,
      lectureId: lecture.id,
      question: 'Translate to Vietnamese',
      recentTranscripts: [],
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockImplementation(async (_s, msgs: readonly TutorChatMessage[]) => {
          capturedPrompt = msgs[0]!.content;
          return {
            answerMd: JSON.stringify({
              reply_md: 'Đã dịch ghi chú sang tiếng Việt.',
              edit_summary: 'Translated notes to Vietnamese',
              ops: [
                {
                  op: 'update_block',
                  target_id: 'blk_text',
                  type: 'paragraph',
                  content_md: 'Thuật toán A* mở rộng các nút theo giá trị f(n) nhỏ nhất.',
                },
                {
                  op: 'update_block',
                  target_id: 'blk_svg',
                  type: 'code',
                  code_lang: 'svg',
                  content_md: '[Visual (svg, read-only): A* Graph]',
                },
                {
                  op: 'append_lines',
                  target_id: 'blk_svg',
                  appended_md: 'corrupted tail',
                },
                {
                  op: 'retract_block',
                  target_id: 'blk_chart',
                },
              ],
            }),
            latencyMs: 50,
          };
        }),
      },
    });

    expect(capturedPrompt).toContain('[Visual (svg, read-only): A* Graph]');
    expect(capturedPrompt).toContain('[Visual (chart, read-only): Costs]');

    const after = store.getBlocks(lecture.id);
    expect(after.find((b) => b.id === 'blk_text')?.contentMd).toBe(
      'Thuật toán A* mở rộng các nút theo giá trị f(n) nhỏ nhất.',
    );
    expect(after.find((b) => b.id === 'blk_svg')?.contentMd).toBe(smallSvg);
    expect(after.find((b) => b.id === 'blk_svg')?.status).toBe('stable');
    expect(after.find((b) => b.id === 'blk_chart')?.contentMd).toBe(smallChart);
    expect(after.find((b) => b.id === 'blk_chart')?.status).toBe('stable');
  });

  it('excludes all svg/chart blocks from multi-batch whole-note transform slices and guards them against rogue ops', async () => {
    const storage = createMemoryStorage();
    const store = new PcNotebookStore({ storage });
    store.saveCourse({ title: 'AI Search', colorHex: '#2563EB', glossaryHint: '' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'Long A* Session');
    store.updateLecture(lecture.id, { status: 'COMPLETED', durationMs: 300_000 });

    const blocks: NoteBlock[] = [
      ...Array.from({ length: 12 }, (_, idx) =>
        makeBlock({
          id: `blk_p_${idx + 1}`,
          lectureId: lecture.id,
          sortKey: `a${String(idx + 1).padStart(4, '0')}`,
          type: 'paragraph',
          contentMd: `English note section ${idx + 1} explaining heuristic search properties.`,
        }),
      ),
      makeBlock({
        id: 'blk_batch_svg',
        lectureId: lecture.id,
        sortKey: 'a0013',
        type: 'code',
        codeLang: 'svg',
        contentMd: smallSvg,
      }),
      makeBlock({
        id: 'blk_batch_chart',
        lectureId: lecture.id,
        sortKey: 'a0014',
        type: 'code',
        codeLang: 'chart',
        contentMd: smallChart,
      }),
    ];
    store.setBlocks(lecture.id, blocks);

    const seenSystemPrompts: string[] = [];
    await runLiveLectureQaTurn({
      store,
      lectureId: lecture.id,
      question: 'Dịch toàn bộ bài ghi chú sang tiếng Việt',
      recentTranscripts: [],
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockImplementation(async (_s, msgs: readonly TutorChatMessage[]) => {
          const sys = msgs[0]!.content;
          seenSystemPrompts.push(sys);
          const ids = Array.from(sys.matchAll(/"id":"(blk_[^"]+)"/g)).map((m) => m[1]!);
          return {
            answerMd: JSON.stringify({
              reply_md: 'Đã dịch xong.',
              edit_summary: 'Translated notes to Vietnamese',
              ops: [
                ...ids.map((id) => ({
                  op: 'update_block',
                  target_id: id,
                  type: 'paragraph',
                  content_md: `Bản dịch tiếng Việt của ${id}.`,
                })),
                // Rogue attempt to destroy visuals during batch transform
                {
                  op: 'update_block',
                  target_id: 'blk_batch_svg',
                  type: 'code',
                  code_lang: 'svg',
                  content_md: 'corrupted',
                },
                {
                  op: 'retract_block',
                  target_id: 'blk_batch_chart',
                },
              ],
            }),
            latencyMs: 40,
          };
        }),
      },
    });

    expect(seenSystemPrompts.length).toBeGreaterThanOrEqual(2);
    for (const sys of seenSystemPrompts) {
      expect(sys).not.toContain('blk_batch_svg');
      expect(sys).not.toContain('blk_batch_chart');
    }

    const after = store.getBlocks(lecture.id);
    expect(after.find((b) => b.id === 'blk_p_1')?.contentMd).toBe('Bản dịch tiếng Việt của blk_p_1.');
    expect(after.find((b) => b.id === 'blk_p_12')?.contentMd).toBe('Bản dịch tiếng Việt của blk_p_12.');
    expect(after.find((b) => b.id === 'blk_batch_svg')?.contentMd).toBe(smallSvg);
    expect(after.find((b) => b.id === 'blk_batch_chart')?.contentMd).toBe(smallChart);
    expect(after.find((b) => b.id === 'blk_batch_chart')?.status).toBe('stable');
  });

  it('stubs >600-char visual blocks during normal Q&A and rejects rogue mutations against them while leaving <=600-char visuals readable', async () => {
    const largeSvg = `<svg viewBox="0 0 640 340"><title>Huge Diagram</title>${'<rect x="10" y="10" width="20" height="20" />'.repeat(20)}</svg>`;
    expect(largeSvg.length).toBeGreaterThan(600);

    const storage = createMemoryStorage();
    const store = new PcNotebookStore({ storage });
    store.saveCourse({ title: 'Systems', colorHex: '#2563EB', glossaryHint: '' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'Architecture');
    store.updateLecture(lecture.id, { status: 'COMPLETED', durationMs: 60_000 });
    store.setBlocks(lecture.id, [
      makeBlock({ id: 'blk_small_svg', lectureId: lecture.id, sortKey: 'a0001', type: 'code', codeLang: 'svg', contentMd: smallSvg }),
      makeBlock({ id: 'blk_big_svg', lectureId: lecture.id, sortKey: 'a0002', type: 'code', codeLang: 'svg', contentMd: largeSvg }),
    ]);

    const req = buildTutorRequest({
      courseTitle: 'Systems',
      glossaryHint: '',
      lectureTitle: 'Architecture',
      lectureStatus: 'COMPLETED',
      blocks: store.getBlocks(lecture.id),
      recentTranscripts: [],
      priorTurns: [],
      question: 'Explain the key points covered in this session.',
    });

    expect(req.readOnlyVisualIds.has('blk_big_svg')).toBe(true);
    expect(req.readOnlyVisualIds.has('blk_small_svg')).toBe(false);
    expect(req.messages[0]!.content).toContain('[Visual (svg, read-only): Huge Diagram]');
    expect(req.messages[0]!.content).toContain('<circle cx=');

    await runLiveLectureQaTurn({
      store,
      lectureId: lecture.id,
      question: 'Add a brief summary paragraph at the end.',
      recentTranscripts: [],
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockResolvedValue({
          answerMd: JSON.stringify({
            reply_md: 'Added summary.',
            ops: [
              {
                op: 'update_block',
                target_id: 'blk_big_svg',
                type: 'code',
                code_lang: 'svg',
                content_md: '[Visual (svg, read-only): Huge Diagram]',
              },
              {
                op: 'append_block',
                type: 'paragraph',
                content_md: 'Summary of key architectural points.',
              },
            ],
          }),
          latencyMs: 30,
        }),
      },
    });

    const after = store.getBlocks(lecture.id);
    expect(after.find((b) => b.id === 'blk_big_svg')?.contentMd).toBe(largeSvg);
    expect(after.some((b) => b.contentMd === 'Summary of key architectural points.')).toBe(true);
  });

  it('sends full SVG on targeted visual edit, commits valid updated SVG, and rejects broken SVG/chart mutations', async () => {
    const storage = createMemoryStorage();
    const store = new PcNotebookStore({ storage });
    store.saveCourse({ title: 'AI Search', colorHex: '#2563EB', glossaryHint: 'A*' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'Graph Search');
    store.updateLecture(lecture.id, { status: 'COMPLETED', durationMs: 120_000 });

    store.setBlocks(lecture.id, [
      makeBlock({ id: 'blk_svg', lectureId: lecture.id, sortKey: 'a0001', type: 'code', codeLang: 'svg', contentMd: smallSvg }),
      makeBlock({ id: 'blk_chart', lectureId: lecture.id, sortKey: 'a0002', type: 'code', codeLang: 'chart', contentMd: smallChart }),
    ]);

    // 1. Malformed SVG & malformed Chart JSON must be rejected before mutating blocks
    let capturedPrompt = '';
    const badTurns = await runLiveLectureQaTurn({
      store,
      lectureId: lecture.id,
      question: 'Cập nhật sơ đồ SVG để thêm cạnh A->G',
      recentTranscripts: [],
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockImplementation(async (_s, msgs: readonly TutorChatMessage[]) => {
          capturedPrompt = msgs[0]!.content;
          return {
            answerMd: JSON.stringify({
              reply_md: 'Attempted to update visual.',
              ops: [
                {
                  op: 'update_block',
                  target_id: 'blk_svg',
                  type: 'code',
                  code_lang: 'svg',
                  content_md: 'not valid svg',
                },
                {
                  op: 'update_block',
                  target_id: 'blk_chart',
                  type: 'code',
                  code_lang: 'chart',
                  content_md: '{not valid json',
                },
                {
                  op: 'append_block',
                  type: 'code',
                  code_lang: 'svg',
                  content_md: '<svg viewBox="0 0 100 100"><script>alert(1)</script></svg>',
                },
              ],
            }),
            latencyMs: 35,
          };
        }),
      },
    });

    // Full SVG source was sent to LLM because isVisualEditRequest is true
    expect(capturedPrompt).toContain('<circle cx=');
    // Neither block was corrupted and script-only SVG append was rejected
    expect(store.getBlocks(lecture.id)).toHaveLength(2);
    expect(store.getBlocks(lecture.id).find((b) => b.id === 'blk_svg')?.contentMd).toBe(smallSvg);
    expect(store.getBlocks(lecture.id).find((b) => b.id === 'blk_chart')?.contentMd).toBe(smallChart);
    expect(badTurns.at(-1)?.appliedEdit).toBeUndefined();

    // 2. Valid updated SVG commits cleanly (even if LLM omits code_lang on update_block)
    const updatedSvg =
      "<svg viewBox='0 0 240 120'><title>A* Graph Updated</title><circle cx='40' cy='60' r='14' /><line x1='54' y1='60' x2='180' y2='60' stroke='#2563eb' /><circle cx='194' cy='60' r='14' /></svg>";
    const goodTurns = await runLiveLectureQaTurn({
      store,
      lectureId: lecture.id,
      question: 'Cập nhật sơ đồ SVG để thêm cạnh A->G',
      recentTranscripts: [],
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockResolvedValue({
          answerMd: JSON.stringify({
            reply_md: 'Đã cập nhật sơ đồ SVG với cạnh A->G.',
            edit_summary: 'Updated A* SVG diagram',
            ops: [
              {
                op: 'update_block',
                target_id: 'blk_svg',
                type: 'code',
                content_md: updatedSvg,
              },
            ],
          }),
          latencyMs: 40,
        }),
      },
    });

    const updatedBlock = store.getBlocks(lecture.id).find((b) => b.id === 'blk_svg')!;
    expect(updatedBlock.contentMd).toBe(updatedSvg);
    expect(updatedBlock.codeLang).toBe('svg');
    expect(goodTurns.at(-1)?.appliedEdit?.changedCount).toBe(1);
  });

  it('appends a new SVG diagram cleanly without merging it into a trailing SVG block', async () => {
    const storage = createMemoryStorage();
    const store = new PcNotebookStore({ storage });
    store.saveCourse({ title: 'AI Search', colorHex: '#2563EB', glossaryHint: '' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'Multiple Diagrams');
    store.updateLecture(lecture.id, { status: 'COMPLETED', durationMs: 60_000 });

    store.setBlocks(lecture.id, [
      makeBlock({ id: 'blk_svg_1', lectureId: lecture.id, sortKey: 'a0001', type: 'code', codeLang: 'svg', contentMd: smallSvg }),
    ]);

    const secondSvg =
      "<svg viewBox='0 0 200 100'><title>Second Diagram</title><rect x='20' y='20' width='80' height='40' /></svg>";

    await runLiveLectureQaTurn({
      store,
      lectureId: lecture.id,
      question: 'Tạo thêm một sơ đồ SVG minh họa cây tìm kiếm rồi chèn vào cuối ghi chú.',
      recentTranscripts: [],
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockResolvedValue({
          answerMd: JSON.stringify({
            reply_md: 'Đã thêm sơ đồ SVG mới vào cuối ghi chú.',
            ops: [
              {
                op: 'append_block',
                type: 'code',
                code_lang: 'svg',
                content_md: secondSvg,
              },
            ],
          }),
          latencyMs: 30,
        }),
      },
    });

    const blocks = store.getBlocks(lecture.id);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.contentMd).toBe(smallSvg);
    expect(blocks[1]!.contentMd).toBe(secondSvg);
    expect(blocks[1]!.codeLang).toBe('svg');
  });
});
