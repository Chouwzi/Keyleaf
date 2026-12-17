// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserLiveHostLink,
  createHostRuntime,
  InMemoryHostLink,
  InMemoryNotebookPersistence,
  NotebookStore,
  type Lecture,
  type NoteBlock,
} from '../bridge-client';
import {
  DEFAULT_EXPORT_OPTIONS,
  MAX_LIST_NESTING_DEPTH,
  formatExportTimestampMs,
  formatLectureExport,
  formatLectureMarkdown,
  formatLecturePlainText,
  formatLecturePrintableHtml,
  parseFormattedAnswerSegments,
  parseMarkdownListTree,
  resolveOrderedListStart,
  stripHeadingMarkdown,
  toSafeExportFilename,
} from '../shared/noteFormatting';
import {
  GUEST_USER_PROFILE,
  STARRED_LECTURES_STORAGE_KEY,
  USER_PROFILE_STORAGE_KEY,
  deriveProfileInitials,
  useStarredLectures,
  useUserProfile,
  useWorkspaceUiPreferences,
} from '../workspace-views/useWorkspaceStorage';
import {
  FluidDropletOrb,
  Icon,
  ToastProvider,
  ToastViewport,
  buildClosedDropletSpline,
  useToast,
  type IconName,
  type ToastContextValue,
} from './index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function mount(element: React.ReactElement): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
  return container;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = '';
  window.localStorage.clear();
});

describe('ToastContext and ToastViewport', () => {
  it('renders semantic roles, live pulse, action and dismiss buttons with 44px touch targets, and enforces max 3 visible toasts', () => {
    let api!: ToastContextValue;
    const onRetry = vi.fn();

    function Harness() {
      api = useToast();
      return null;
    }

    mount(
      <ToastProvider>
        <Harness />
        <ToastViewport isCompact={false} />
      </ToastProvider>,
    );

    expect(document.querySelector('[data-testid="toast-viewport"]')).toBeNull();

    act(() => {
      api.pushToast({
        kind: 'info',
        title: 'Recording started',
        description: 'Capturing audio from Microphone',
        livePulse: true,
      });
      api.pushToast({
        kind: 'success',
        title: 'Notes saved',
      });
      api.pushToast({
        kind: 'warning',
        title: 'Low microphone level',
        description: 'Increase input sensitivity in Settings',
      });
      api.pushToast({
        kind: 'error',
        title: 'Sync paused',
        description: 'Saved locally until connection returns',
        action: { label: 'Retry', onClick: onRetry },
      });
    });

    const viewport = document.querySelector('[data-testid="toast-viewport"]') as HTMLElement;
    expect(viewport).not.toBeNull();
    expect(viewport.className).toContain('left-6');
    expect(viewport.style.zIndex).toBe('var(--z-toast)');

    // Oldest ("Recording started") evicted so only 3 remain
    const cards = viewport.querySelectorAll('[data-toast-kind]');
    expect(cards).toHaveLength(3);
    expect(cards[0]?.getAttribute('data-toast-kind')).toBe('success');
    expect(cards[0]?.getAttribute('role')).toBe('status');
    expect(cards[0]?.getAttribute('aria-live')).toBe('polite');

    expect(cards[1]?.getAttribute('data-toast-kind')).toBe('warning');
    expect(cards[1]?.getAttribute('role')).toBe('alert');
    expect(cards[1]?.getAttribute('aria-live')).toBe('assertive');

    expect(cards[2]?.getAttribute('data-toast-kind')).toBe('error');
    expect(cards[2]?.getAttribute('role')).toBe('alert');

    // Verify >=44x44px hit targets on both action and close buttons
    const retryBtn = Array.from(viewport.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Retry',
    ) as HTMLButtonElement;
    expect(retryBtn).toBeDefined();
    expect(retryBtn.className).toContain('min-h-[44px]');
    expect(retryBtn.className).toContain('min-w-[44px]');

    const closeButtons = viewport.querySelectorAll('button[aria-label="Dismiss notification"]');
    expect(closeButtons).toHaveLength(3);
    for (const btn of closeButtons) {
      expect(btn.className).toContain('min-h-[44px]');
      expect(btn.className).toContain('min-w-[44px]');
    }

    // Action button runs callback and dismisses its toast
    act(() => {
      retryBtn.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(viewport.querySelectorAll('[data-toast-kind]')).toHaveLength(2);

    // Dismiss button removes individual toast
    const firstClose = viewport.querySelector(
      'button[aria-label="Dismiss notification"]',
    ) as HTMLButtonElement;
    act(() => {
      firstClose.click();
    });
    expect(viewport.querySelectorAll('[data-toast-kind]')).toHaveLength(1);

    // clearToasts removes all remaining
    act(() => {
      api.clearToasts();
    });
    expect(document.querySelector('[data-testid="toast-viewport"]')).toBeNull();
  });

  it('auto-dismisses after default duration, pauses on mouse enter, resumes on mouse leave, and supports mobile layout', () => {
    vi.useFakeTimers();
    let api!: ToastContextValue;

    function Harness() {
      api = useToast();
      return null;
    }

    mount(
      <ToastProvider>
        <Harness />
        <ToastViewport isCompact={true} />
      </ToastProvider>,
    );

    act(() => {
      api.pushToast({ kind: 'info', title: 'Export ready' });
    });

    const viewport = document.querySelector('[data-testid="toast-viewport"]') as HTMLElement;
    expect(viewport.className).toContain('top-[64px]');
    expect(viewport.className).toContain('max-w-[362px]');

    const card = viewport.querySelector('[data-toast-kind="info"]') as HTMLElement;
    expect(card).not.toBeNull();

    // Advance 2s, pause via hover, advance another 4s -> toast must remain visible while hovered
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(document.querySelector('[data-toast-kind="info"]')).not.toBeNull();

    // Resume on mouseleave -> dismisses after remaining ~1.5s
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(document.querySelector('[data-toast-kind="info"]')).toBeNull();
  });

  it('degrades safely as a no-op when useToast is called outside ToastProvider', () => {
    let api!: ToastContextValue;
    function Standalone() {
      api = useToast();
      return <div>ok</div>;
    }
    mount(<Standalone />);
    expect(api.toasts).toEqual([]);
    expect(api.pushToast({ kind: 'info', title: 'No-op' })).toBe('toast-noop');
    expect(() => api.dismissToast('missing')).not.toThrow();
    expect(() => api.clearToasts()).not.toThrow();
  });
});

describe('Additive Stitch Icons & FluidDropletOrb', () => {
  it('renders all 10 additive inline SVG icons with 1.5px stroke and filled star support', () => {
    const newIcons: IconName[] = [
      'menu',
      'chevron-left',
      'arrow-right',
      'arrow-up',
      'home',
      'book',
      'star',
      'upload',
      'share',
      'x-circle',
    ];

    const el = mount(
      <div>
        {newIcons.map((name) => (
          <Icon key={name} name={name} data-icon-name={name} />
        ))}
        <Icon name="star" filled data-icon-name="star-filled" />
      </div>,
    );

    for (const name of newIcons) {
      const svg = el.querySelector(`svg[data-icon-name="${name}"]`);
      expect(svg, `Expected SVG for ${name}`).not.toBeNull();
      expect(svg?.getAttribute('stroke-width')).toBe('1.5');
      expect(svg?.getAttribute('aria-hidden')).toBe('true');
      expect(svg?.children.length).toBeGreaterThan(0);
    }

    const filledStar = el.querySelector('svg[data-icon-name="star-filled"]');
    expect(filledStar?.getAttribute('fill')).toBe('currentColor');
  });

  it('renders FluidDropletOrb across presets, wraps custom children, and freezes statically under reduced motion', () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query.includes('prefers-reduced-motion'),
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );

    const el = mount(
      <div>
        <FluidDropletOrb size="lg" interactive />
        <FluidDropletOrb size="sm" theme="dark">
          <canvas data-testid="fluid-sound-visualizer" />
        </FluidDropletOrb>
      </div>,
    );

    const orbs = el.querySelectorAll('[data-testid="fluid-droplet-orb"]');
    expect(orbs).toHaveLength(2);
    expect(orbs[0]?.tagName).toBe('BUTTON');
    expect(orbs[0]?.className).toContain('min-h-[44px]');
    expect(orbs[0]?.getAttribute('data-reduced-motion')).toBe('true');
    expect(orbs[0]?.querySelector('svg path')).not.toBeNull();
    expect(rafSpy).not.toHaveBeenCalled();

    // Child-wrapping mode renders custom visualizer instead of fallback SVG
    expect(orbs[1]?.querySelector('[data-testid="fluid-sound-visualizer"]')).not.toBeNull();
    expect(orbs[1]?.querySelector('svg')).toBeNull();

    const spline = buildClosedDropletSpline(new Array(24).fill(29), 0);
    expect(spline.startsWith('M ')).toBe(true);
    expect(spline.endsWith(' Z')).toBe(true);
    expect(spline).toContain(' C ');
  });

  it('guards FluidDropletOrb SVG gradients against dark-mode inversion with non-#ffffff ice-blue stops and forcedColorAdjust none', () => {
    const el = mount(
      <div>
        <div data-testid="orb-light-host">
          <FluidDropletOrb size="lg" theme="light" />
        </div>
        <div data-testid="orb-dark-host">
          <FluidDropletOrb size="lg" theme="dark" />
        </div>
      </div>,
    );

    const lightSvg = el.querySelector('[data-testid="orb-light-host"] svg') as SVGSVGElement;
    const darkSvg = el.querySelector('[data-testid="orb-dark-host"] svg') as SVGSVGElement;
    expect(lightSvg).not.toBeNull();
    expect(darkSvg).not.toBeNull();

    for (const svg of [lightSvg, darkSvg]) {
      const styleAttr = svg.getAttribute('style') ?? '';
      expect(styleAttr.toLowerCase()).toContain('forced-color-adjust: none');
      expect(styleAttr.toLowerCase()).toContain('color-scheme: light');

      const stopColors = Array.from(svg.querySelectorAll('stop')).map((stop) =>
        (stop.getAttribute('stop-color') ?? '').trim().toLowerCase(),
      );
      expect(stopColors.length).toBeGreaterThanOrEqual(8);
      expect(stopColors).not.toContain('#ffffff');
      expect(stopColors).not.toContain('#fff');
      expect(stopColors).not.toContain('white');
    }

    const lightStopColors = Array.from(lightSvg.querySelectorAll('stop')).map((stop) =>
      (stop.getAttribute('stop-color') ?? '').trim().toLowerCase(),
    );
    expect(lightStopColors).toContain('#eff6ff');
    expect(lightStopColors).toContain('#e0f2fe');

    const darkStopColors = Array.from(darkSvg.querySelectorAll('stop')).map((stop) =>
      (stop.getAttribute('stop-color') ?? '').trim().toLowerCase(),
    );
    expect(darkStopColors).toContain('#dbeafe');
    expect(darkStopColors).toContain('#bae6fd');

    // Dark-mode pedestal keeps subtle blue sheen and dark surface
    const darkPedestal = darkSvg.parentElement as HTMLElement;
    expect(darkPedestal.style.boxShadow).toContain('rgba(147, 197, 253, 0.16)');
  });
});

describe('noteFormatting export helpers and useWorkspaceStorage hooks', () => {
  const sampleLecture: Lecture = {
    id: 'lec_1',
    courseId: 'course_1',
    title: 'Balanced Search Trees & Rotations',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_300_000,
    durationMs: 300_000,
    audioPath: 'lec_1.ogg',
    status: 'COMPLETED',
  };

  const sampleBlocks: NoteBlock[] = [
    {
      id: 'b1',
      lectureId: 'lec_1',
      sortKey: 'a0',
      type: 'h2',
      contentMd: 'AVL Balance Factor',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 42_000,
      audioEndMs: 60_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    },
    {
      id: 'b2',
      lectureId: 'lec_1',
      sortKey: 'a1',
      type: 'callout',
      contentMd: 'Always check **height** difference after insert.',
      codeLang: null,
      calloutKind: 'exam_tip',
      audioStartMs: 95_000,
      audioEndMs: 110_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    },
    {
      id: 'b3',
      lectureId: 'lec_1',
      sortKey: 'a2',
      type: 'audio_bookmark',
      contentMd: 'Board trace of LR double rotation.',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 185_000,
      audioEndMs: 205_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    },
  ];

  it('formats lecture export, plain text, printable HTML, timestamps, and safe filenames', () => {
    expect(DEFAULT_EXPORT_OPTIONS).toEqual({
      includeTimestamps: true,
      includeCallouts: true,
      includeAudioMoments: false,
    });
    expect(formatExportTimestampMs(95_000)).toBe('01:35');
    expect(formatExportTimestampMs(3_665_000)).toBe('1:01:05');
    expect(toSafeExportFilename('Balanced Search Trees & Rotations!', '.md')).toBe(
      'balanced-search-trees-rotations.md',
    );

    const defaultOut = formatLectureExport(sampleLecture, sampleBlocks);
    expect(defaultOut).toContain('## AVL Balance Factor [00:42]');
    expect(defaultOut).toContain('Exam Tip');
    expect(defaultOut).not.toContain('Saved Audio Moments');

    const strippedOut = formatLectureExport(sampleLecture, sampleBlocks, {
      includeTimestamps: false,
      includeCallouts: false,
      includeAudioMoments: true,
    });
    expect(strippedOut).not.toContain('[00:42]');
    expect(strippedOut).not.toContain('Exam Tip');
    expect(strippedOut).toContain('## Saved Audio Moments');
    expect(strippedOut).toContain('[03:05] Board trace of LR double rotation.');

    const plainOut = formatLecturePlainText(sampleLecture, sampleBlocks, {
      includeTimestamps: true,
      includeCallouts: true,
      includeAudioMoments: true,
    });
    expect(plainOut).toContain('EXAM TIP: [01:35] Always check height difference after insert.');
    expect(plainOut).not.toContain('**height**');

    const htmlOut = formatLecturePrintableHtml(sampleLecture, sampleBlocks, {
      includeAudioMoments: true,
    });
    expect(htmlOut).toContain('<!DOCTYPE html>');
    expect(htmlOut).toContain('Balanced Search Trees &amp; Rotations');
    expect(htmlOut).toContain('Saved Audio Moments');
    expect(htmlOut).not.toMatch(/gradient\(/i);
  });

  it('parses nested & mixed lists, dedent-to-intermediate reuse, depth-6 cap, and marker edge cases in parseMarkdownListTree', () => {
    expect(MAX_LIST_NESTING_DEPTH).toBe(6);

    // Mixed nesting: ordered -> bullet + sibling ordered under same parent
    const mixed = parseMarkdownListTree(
      [
        '1. Initialize queue',
        '  - Push start node',
        '  • Mark visited',
        '  2. Track distance',
        '  3. Track parent',
        '2. Relax edges',
        '\t- Update shortest path',
      ].join('\n'),
      'numbered',
    );
    expect(mixed.kind).toBe('numbered');
    expect(mixed.explicitStart).toBe(1);
    expect(mixed.items).toHaveLength(2);
    expect(mixed.items[0]!.text).toBe('Initialize queue');
    expect(mixed.items[0]!.children).toHaveLength(2);
    expect(mixed.items[0]!.children[0]).toEqual({
      kind: 'bullet',
      explicitStart: null,
      items: [
        { text: 'Push start node', children: [] },
        { text: 'Mark visited', children: [] },
      ],
    });
    expect(mixed.items[0]!.children[1]).toEqual({
      kind: 'numbered',
      explicitStart: 2,
      items: [
        { text: 'Track distance', children: [] },
        { text: 'Track parent', children: [] },
      ],
    });
    expect(mixed.items[1]!.children[0]!.items[0]!.text).toBe('Update shortest path');

    // Dedent-to-intermediate reuses matching last child list instead of creating duplicate sibling <ul>
    const dedent = parseMarkdownListTree(
      ['- A', '    - Deep', '  - Mid', '    - UnderMid'].join('\n'),
      'bullet',
    );
    expect(dedent.items).toHaveLength(1);
    expect(dedent.items[0]!.children).toHaveLength(1);
    expect(dedent.items[0]!.children[0]!.items.map((x) => x.text)).toEqual(['Deep', 'Mid']);
    expect(dedent.items[0]!.children[0]!.items[1]!.children[0]!.items[0]!.text).toBe('UnderMid');

    // Depth cap strictly enforces MAX_LIST_NESTING_DEPTH = 6
    const deepInput = Array.from({ length: 8 }, (_, idx) => `${'  '.repeat(idx)}- L${idx + 1}`).join(
      '\n',
    );
    const deepTree = parseMarkdownListTree(deepInput, 'bullet');
    const measureMaxDepth = (tree: ReturnType<typeof parseMarkdownListTree>, d = 1): number => {
      let best = d;
      for (const item of tree.items) {
        for (const child of item.children) {
          best = Math.max(best, measureMaxDepth(child, d + 1));
        }
      }
      return best;
    };
    expect(measureMaxDepth(deepTree)).toBe(MAX_LIST_NESTING_DEPTH);
    // Levels 6, 7, 8 are siblings at depth 6
    let cursor = deepTree;
    for (let level = 1; level < MAX_LIST_NESTING_DEPTH; level += 1) {
      cursor = cursor.items[0]!.children[0]!;
    }
    expect(cursor.items.map((x) => x.text)).toEqual(['L6', 'L7', 'L8']);

    // Plain decimals, bold/italic markers, unmarked lines, baseIndent, and ordered bounds
    const edgeTree = parseMarkdownListTree(
      ['    3.14 is pi', '    **Bold item**', '    *Italic item*', '    0. Zero', '    1000001. Huge'].join(
        '\n',
      ),
      'bullet',
    );
    expect(edgeTree.items.map((x) => x.text)).toEqual([
      '3.14 is pi',
      '**Bold item**',
      '*Italic item*',
      '0. Zero',
      '1000001. Huge',
    ]);

    const legacyNumbered = parseMarkdownListTree('Step A\nStep B', 'numbered');
    expect(legacyNumbered.explicitStart).toBeNull();
    expect(legacyNumbered.items.map((x) => x.text)).toEqual(['Step A', 'Step B']);

    const explicitStartTree = parseMarkdownListTree('5) Fifth\n6) Sixth', 'numbered');
    expect(explicitStartTree.explicitStart).toBe(5);
    expect(explicitStartTree.items.map((x) => x.text)).toEqual(['Fifth', 'Sixth']);

    // resolveOrderedListStart contract
    expect(resolveOrderedListStart(true, 4, 1)).toBe(4);
    expect(resolveOrderedListStart(true, 4, 9)).toBe(4);
    expect(resolveOrderedListStart(false, 4, 5)).toBe(5);
    expect(resolveOrderedListStart(false, 4, 1)).toBe(1);
    expect(resolveOrderedListStart(false, 4, null)).toBe(1);
  });

  it('exports nested lists cleanly (no "-   - child"), strips heading #, tracks continuous numbering, prefixes multi-line callouts, and escapes nested HTML XSS', () => {
    const mk = (overrides: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'type' | 'contentMd'>): NoteBlock => ({
      lectureId: 'lec_1',
      sortKey: 'a0',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 12_000,
      audioEndMs: 20_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
      ...overrides,
    });

    const blocks: NoteBlock[] = [
      mk({ id: 'h1', sortKey: 'a0', type: 'h2', contentMd: '## **A* Search** & \\(O(n \\log n)\\)' }),
      mk({
        id: 'b_nested',
        sortKey: 'a1',
        type: 'bullet',
        contentMd: '- Parent **A* Search**\n  - Child detail\n    - Deep `<img src=x onerror=alert(1)>`',
      }),
      mk({
        id: 'n1',
        sortKey: 'a2',
        type: 'numbered',
        contentMd: '1. First step\n  - Sub-bullet does not inflate count',
      }),
      mk({
        id: 'bm_skip',
        sortKey: 'a3',
        type: 'audio_bookmark',
        contentMd: 'Bookmark between steps',
        audioStartMs: 30_000,
      }),
      mk({
        id: 'co_omit',
        sortKey: 'a4',
        type: 'callout',
        calloutKind: 'note',
        contentMd: 'Line one of callout\nLine two of callout',
        audioStartMs: 35_000,
      }),
      mk({
        id: 'n2',
        sortKey: 'a5',
        type: 'numbered',
        contentMd: '1. Second step\n  1. Nested sub-step',
      }),
      mk({ id: 'sep', sortKey: 'a6', type: 'h3', contentMd: '### Next Phase' }),
      mk({
        id: 'n3',
        sortKey: 'a7',
        type: 'numbered',
        contentMd: '5. Fifth step after heading\n6. Sixth step',
      }),
      mk({
        id: 'n4',
        sortKey: 'a8',
        type: 'numbered',
        contentMd: '1. Seventh step continues from 6',
      }),
    ];

    // Markdown export
    const md = formatLectureMarkdown(sampleLecture, blocks);
    expect(md).toContain('## **A* Search** & \\(O(n \\log n)\\)');
    expect(md).not.toContain('## ##');
    expect(md).not.toContain('-   - Child detail');
    expect(md).toContain('- Parent **A* Search**\n  - Child detail\n    - Deep');
    expect(md).toContain('> **note:** Line one of callout\n> Line two of callout');
    expect(md).toContain('5. Fifth step after heading\n6. Sixth step\n\n7. Seventh step continues from 6');

    // Lecture export with callouts omitted -> n1 and n2 stay continuously numbered (1., 2.) across skipped audio_bookmark + omitted callout!
    const expOmit = formatLectureExport(sampleLecture, blocks, {
      includeTimestamps: true,
      includeCallouts: false,
      includeAudioMoments: false,
    });
    expect(expOmit).toContain('## **A* Search** & \\(O(n \\log n)\\) [00:12]');
    expect(expOmit).not.toContain('## ##');
    expect(expOmit).toContain('- [00:12] Parent **A* Search**\n  - Child detail\n');
    expect(expOmit).not.toContain('-   - Child detail');
    expect(expOmit).toContain('1. [00:12] First step\n  - Sub-bullet does not inflate count');
    expect(expOmit).toContain('2. [00:12] Second step\n  1. Nested sub-step');
    expect(expOmit).toContain('5. [00:12] Fifth step after heading\n6. Sixth step');
    expect(expOmit).toContain('7. [00:12] Seventh step continues from 6');

    // Lecture export with callouts included -> multi-line callout has `> ` on continuation line
    const expWithCallout = formatLectureExport(sampleLecture, blocks, {
      includeTimestamps: true,
      includeCallouts: true,
    });
    expect(expWithCallout).toContain('> **Note** [00:35]: Line one of callout\n> Line two of callout');

    // Plain text export: strips heading #, bold with single *, and \(...\), preserves nested indentation & continuous numbering
    const plain = formatLecturePlainText(sampleLecture, blocks, {
      includeTimestamps: true,
      includeCallouts: false,
    });
    expect(plain).toContain('[00:12] A* Search & O(n \\log n)');
    expect(plain).not.toContain('## ');
    expect(plain).toContain('- [00:12] Parent A* Search\n  - Child detail');
    expect(plain).not.toContain('-   - Child detail');
    expect(plain).toContain('1. [00:12] First step\n  - Sub-bullet does not inflate count');
    expect(plain).toContain('2. [00:12] Second step\n  1. Nested sub-step');
    expect(plain).toContain('5. [00:12] Fifth step after heading\n6. Sixth step');
    expect(plain).toContain('7. [00:12] Seventh step continues from 6');

    // Printable HTML: nested <ul>/<ol>, start="N", nested marker CSS, zero gradient(, XSS escaped at every depth
    const html = formatLecturePrintableHtml(sampleLecture, blocks, {
      includeTimestamps: false,
      includeCallouts: false,
    });
    expect(html).not.toMatch(/gradient\(/i);
    expect(html).toContain('ul ul');
    expect(html).toContain('ul ul ul');
    expect(html).toContain('ol ol');
    expect(html).toContain('ol ol ol');
    expect(html).toContain('<h2 class="heading">A* Search &amp; O(n \\log n) </h2>');
    expect(html).toContain(
      '<ul><li>Parent A* Search<ul><li>Child detail<ul><li>Deep &lt;img src=x onerror=alert(1)&gt;</li></ul></li></ul></li></ul>',
    );
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('<ol><li>First step<ul><li>Sub-bullet does not inflate count</li></ul></li></ol>');
    expect(html).toContain('<ol start="2"><li>Second step<ol><li>Nested sub-step</li></ol></li></ol>');
    expect(html).toContain('<ol start="5"><li>Fifth step after heading</li><li>Sixth step</li></ol>');
    expect(html).toContain('<ol start="7"><li>Seventh step continues from 6</li></ol>');
  });

  it('keeps stripHeadingMarkdown, parseMarkdownListTree, and plain-text export strictly linear (<20ms) on adversarial ReDoS inputs', () => {
    const adversarialHeading = `## ${'[a]('.repeat(4_000)}${'==a'.repeat(2_000)}${'\\(x'.repeat(2_000)}${'$5 '.repeat(2_000)}`;
    const t0 = performance.now();
    const cleaned = stripHeadingMarkdown(adversarialHeading);
    const dtHeading = performance.now() - t0;
    expect(cleaned.length).toBeGreaterThan(0);
    expect(dtHeading).toBeLessThan(20);

    const adversarialList = Array.from({ length: 1_000 }, (_, i) => `${'  '.repeat(i % 10)}- Item ${i}`).join(
      '\n',
    );
    const t1 = performance.now();
    const tree = parseMarkdownListTree(adversarialList, 'bullet');
    const dtList = performance.now() - t1;
    expect(tree.items.length).toBeGreaterThan(0);
    expect(dtList).toBeLessThan(20);

    const t2 = performance.now();
    const plain = formatLecturePlainText(undefined, [
      {
        id: 'adv',
        lectureId: 'lec_1',
        sortKey: 'a0',
        type: 'paragraph',
        contentMd: `${'**a '.repeat(3_000)}${'*b '.repeat(3_000)}${'\\(x'.repeat(3_000)}${'[a]('.repeat(3_000)}`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 0,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1,
      },
    ]);
    const dtPlain = performance.now() - t2;
    expect(plain.length).toBeGreaterThan(0);
    expect(dtPlain).toBeLessThan(20);
  });

  it('persists user profile, starred lectures, and UI preferences cleanly in localStorage', () => {
    expect(deriveProfileInitials('Minh Tran')).toBe('MT');
    expect(deriveProfileInitials('', 'alex@university.edu')).toBe('AL');

    let profileApi!: ReturnType<typeof useUserProfile>;
    let starredApi!: ReturnType<typeof useStarredLectures>;
    let uiPrefsApi!: ReturnType<typeof useWorkspaceUiPreferences>;

    function StorageHarness() {
      profileApi = useUserProfile();
      starredApi = useStarredLectures();
      uiPrefsApi = useWorkspaceUiPreferences();
      return null;
    }

    mount(<StorageHarness />);
    expect(profileApi.profile).toEqual(GUEST_USER_PROFILE);
    expect(starredApi.isStarred('lec_1')).toBe(false);

    act(() => {
      profileApi.saveProfile({
        name: 'Minh Tran',
        email: 'minh@university.edu',
        initials: '',
        plan: 'Academic',
        provider: 'email',
        signedInAt: 123456,
      });
      starredApi.toggleStarred('lec_1');
      uiPrefsApi.saveUiPreferences({
        lastActiveView: 'home',
        exportOptions: {
          includeTimestamps: false,
          includeCallouts: true,
          includeAudioMoments: true,
        },
      });
    });

    expect(profileApi.profile.initials).toBe('MT');
    expect(JSON.parse(window.localStorage.getItem(USER_PROFILE_STORAGE_KEY) ?? '{}').email).toBe(
      'minh@university.edu',
    );
    expect(starredApi.isStarred('lec_1')).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(STARRED_LECTURES_STORAGE_KEY) ?? '[]')).toEqual([
      'lec_1',
    ]);
    expect(uiPrefsApi.uiPreferences.lastActiveView).toBe('home');
    expect(uiPrefsApi.uiPreferences.exportOptions.includeAudioMoments).toBe(true);

    act(() => {
      starredApi.toggleStarred('lec_1');
      profileApi.signOutToGuest();
    });
    expect(starredApi.isStarred('lec_1')).toBe(false);
    expect(profileApi.profile.provider).toBe('guest');
  });
});

describe('Additive HostLink/HostRuntime methods (createBlankLecture, importAudioFile, getAudioBlob)', () => {
  it('supports blank lecture creation and audio file import on InMemoryHostLink via HostRuntime', async () => {
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
    const runtime = createHostRuntime(link);
    runtime.start();

    const courseId = runtime.read().document.activeCourseId!;
    const blankId = runtime.createBlankLecture(courseId, 'Week 4 Review');
    expect(blankId).toBeTruthy();

    const snapAfterBlank = runtime.read().document;
    expect(snapAfterBlank.activeLectureId).toBe(blankId);
    const blankLec = snapAfterBlank.lectures.find((l) => l.id === blankId);
    expect(blankLec?.title).toBe('Week 4 Review');
    expect(blankLec?.status).toBe('COMPLETED');
    expect(blankLec?.durationMs).toBe(0);
    expect(snapAfterBlank.blocks).toHaveLength(1);
    expect(snapAfterBlank.blocks[0]?.status).toBe('user_locked');

    const audioFile = new File([new Uint8Array([1, 2, 3, 4])], 'lecture_05_graphs.wav', {
      type: 'audio/wav',
    });
    const importedId = await runtime.importAudioFile(courseId, audioFile);
    expect(importedId).toBeTruthy();
    const importedLec = runtime.read().document.lectures.find((l) => l.id === importedId);
    expect(importedLec?.title).toBe('lecture 05 graphs');

    const retrievedBlob = await runtime.getAudioBlob(importedId!);
    expect(retrievedBlob).toBe(audioFile);

    runtime.dispose();
  });

  it('supports blank lecture creation and audio import/retrieval on BrowserLiveHostLink without mic prompt', async () => {
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      seedDemo: false,
    });
    const course = store.saveCourse({ title: 'Systems', colorHex: '#2563EB', glossaryHint: '' });
    const audioSessionFactory = vi.fn();

    const live = new BrowserLiveHostLink({
      store,
      audioSessionFactory,
    });
    const runtime = createHostRuntime(live);
    runtime.start();

    const blankId = runtime.createBlankLecture(course.id);
    expect(blankId).toBeTruthy();
    expect(audioSessionFactory).not.toHaveBeenCalled();

    const snap = runtime.read().document;
    expect(snap.activeLectureId).toBe(blankId);
    expect(snap.blocks).toHaveLength(1);
    expect(snap.blocks[0]?.status).toBe('user_locked');

    const audioFile = new File([new Uint8Array([9, 8, 7, 6])], 'seminar_recording.webm', {
      type: 'audio/webm',
    });
    const importedId = await runtime.importAudioFile(course.id, audioFile);
    expect(importedId).toBeTruthy();
    const savedBlob = await runtime.getAudioBlob(importedId!);
    expect(savedBlob).not.toBeNull();
    expect(savedBlob?.size).toBe(4);

    runtime.dispose();
  });

  it('DR-04 & DR-09: stripHeadingMarkdown runs in O(n) on unclosed \\vec{ and export collapses multiline/degenerate headings', () => {
    const start = performance.now();
    const cleaned = stripHeadingMarkdown('\\vec{'.repeat(6000));
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(20);
    expect(cleaned.length).toBeGreaterThan(0);

    const exported = formatLectureMarkdown(
      {
        id: 'lec_h',
        courseId: 'c1',
        title: 'Title',
        startedAt: 1,
        endedAt: 2,
        durationMs: 1000,
        audioPath: '',
        status: 'COMPLETED',
      },
      [
        {
          id: 'h_ml',
          lectureId: 'lec_h',
          sortKey: 'a0',
          type: 'h2',
          contentMd: '## Line one\nLine two',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: 1,
        },
        {
          id: 'h_deg',
          lectureId: 'lec_h',
          sortKey: 'a1',
          type: 'h2',
          contentMd: '##   ',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 1000,
          audioEndMs: 2000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: 1,
        },
      ],
    );
    expect(exported).toContain('## Line one Line two');
    expect(exported).not.toContain('## Line one\nLine two');
    expect(exported).not.toContain('## ##');
  });

  it('SQ-02/03/04: list marker and QA heading parsing stay strictly O(n) on huge whitespace lines', () => {
    const spaces = ' '.repeat(25000);
    const start = performance.now();
    const ordTree = parseMarkdownListTree(`1. ${spaces}Item A\n2. ${spaces}Item B`, 'numbered');
    const bulTree = parseMarkdownListTree(`- ${spaces}Bullet A\n  - ${spaces}Child`, 'bullet');
    const qaSegs = parseFormattedAnswerSegments(`## ${spaces}Heading\n\n### ${spaces}\n\nBody`);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(30);
    expect(ordTree.items.map((item) => item.text)).toEqual(['Item A', 'Item B']);
    expect(bulTree.items[0]?.text).toBe('Bullet A');
    expect(bulTree.items[0]?.children[0]?.items[0]?.text).toBe('Child');
    expect(qaSegs.some((s) => s.kind === 'heading' && s.rawText === 'Heading')).toBe(true);
  });

  it('DR3-01/02: parses empty parent list markers without literalizing them, keeps QA prose strict, and runs COLORED_HIGHLIGHT_EXPORT_RE in O(n)', () => {
    // 1. Empty parent list items with nested child lists preserve empty text & explicitStart
    const emptyBullet = parseMarkdownListTree('- \n  - Child bullet', 'bullet');
    expect(emptyBullet.items).toEqual([
      {
        text: '',
        children: [{ kind: 'bullet', explicitStart: null, items: [{ text: 'Child bullet', children: [] }] }],
      },
    ]);

    const emptyOrdered = parseMarkdownListTree('5. \n  - Child under 5\n6. Next item', 'numbered');
    expect(emptyOrdered.explicitStart).toBe(5);
    expect(emptyOrdered.items[0]?.text).toBe('');
    expect(emptyOrdered.items[0]?.children[0]?.items[0]?.text).toBe('Child under 5');
    expect(emptyOrdered.items[1]?.text).toBe('Next item');

    // Non-marker lines like dividers or decimals stay literal text
    expect(parseMarkdownListTree('---', 'bullet').items[0]?.text).toBe('---');
    expect(parseMarkdownListTree('-1', 'bullet').items[0]?.text).toBe('-1');
    expect(parseMarkdownListTree('3.14', 'numbered').items[0]?.text).toBe('3.14');

    // Q&A boundary detection stays strict: bare "-" or "5." prose lines do NOT start lists
    const qaProse = parseFormattedAnswerSegments('Intro\n\n-\n\n5.');
    expect(qaProse.every((s) => s.kind === 'paragraph')).toBe(true);

    // 2. COLORED_HIGHLIGHT_EXPORT_RE stays O(n) on unclosed ==[blue](# repeats and preserves "=" in URLs
    const start = performance.now();
    const unclosed = stripHeadingMarkdown('==[blue](#'.repeat(20_000));
    const elapsed = performance.now() - start;
    expect(elapsed, `COLORED_HIGHLIGHT_EXPORT_RE took ${elapsed.toFixed(2)}ms`).toBeLessThan(30);
    expect(unclosed.length).toBeGreaterThan(0);

    expect(stripHeadingMarkdown('==[blue](https://example.com/q?a=1&b=2)==')).toBe('blue');
    expect(stripHeadingMarkdown('==[blue](n log n)==')).toBe('(n log n)');
  });
});
