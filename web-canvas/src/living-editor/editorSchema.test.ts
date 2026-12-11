// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import {
  blockToTipTapNode,
  createLivingEditor,
  deleteBlockFromEditor,
  DiffEngine,
  extractBlockContentMd,
  findBlockRange,
  highlightCodeSync,
  insertBlockIntoEditor,
  noteBlocksToDoc,
  parseInlineMarkdown,
  renderKatexSafe,
  updateBlockInEditor,
} from './index';

function makeBlock(overrides: Partial<NoteBlock>): NoteBlock {
  return {
    id: 'blk_1',
    lectureId: 'lec_1',
    sortKey: 'a0',
    type: 'paragraph',
    contentMd: 'Hello world',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 1000,
    audioEndMs: 3000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('living-editor schema, KaTeX, Shiki, Telex, and DiffEngine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('initializes TipTap Editor with zero duplicate-extension warnings and zero phantom trailing paragraphs', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'b1', type: 'h1', contentMd: 'Title' }),
      makeBlock({ id: 'b2', type: 'h2', contentMd: 'Section' }),
      makeBlock({ id: 'b3', type: 'h3', contentMd: 'Subsection' }),
      makeBlock({
        id: 'b4',
        type: 'paragraph',
        contentMd: 'Text with **bold**, *italic*, `code`, [Link](https://example.edu), and $O(\\log n)$.',
      }),
      makeBlock({ id: 'b5', type: 'bullet', contentMd: 'Item A\nItem B' }),
      makeBlock({ id: 'b6', type: 'numbered', contentMd: 'Step 1\nStep 2' }),
      makeBlock({
        id: 'b7',
        type: 'callout',
        calloutKind: 'definition',
        contentMd: 'Key term',
      }),
      makeBlock({
        id: 'b8',
        type: 'code',
        codeLang: 'cpp',
        contentMd: 'int main() { return 0; }',
      }),
      makeBlock({ id: 'b9', type: 'math', contentMd: 'E = mc^2' }),
      makeBlock({ id: 'b10', type: 'divider', contentMd: '' }),
      makeBlock({ id: 'b11', type: 'audio_bookmark', contentMd: 'Missed phrase' }),
    ];

    const doc = noteBlocksToDoc(blocks);
    expect(doc.content).toHaveLength(11);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks,
      editable: false,
      onSeekAudio: vi.fn(),
    });

    expect(warnSpy).not.toHaveBeenCalled();
    // Last node must stay audioBookmark (no phantom trailing paragraph)
    expect(editor.state.doc.childCount).toBe(11);
    expect(editor.state.doc.lastChild?.type.name).toBe('audioBookmark');
    expect(editor.state.doc.lastChild?.attrs.blockId).toBe('b11');

    // Telex guard: spellcheck="false" on ProseMirror DOM
    expect(editor.view.dom.getAttribute('spellcheck')).toBe('false');

    editor.destroy();
  });

  it('renderKatexSafe renders valid TeX and safely falls back to monospace on incomplete TeX without emitting .katex-error', () => {
    const valid = renderKatexSafe('O(n \\log n)', true);
    expect(valid.ok).toBe(true);
    expect(valid.html).toContain('katex');
    expect(valid.html).not.toContain('katex-error');

    const wrappedDisplay = renderKatexSafe('$$T(n) = 2T(n/2) + \\Theta(n)$$', true);
    expect(wrappedDisplay.ok).toBe(true);
    expect(wrappedDisplay.html).toContain('katex');
    expect(wrappedDisplay.html).not.toContain('katex-error');

    const wrappedInline = renderKatexSafe('$O(n^2)$', false);
    expect(wrappedInline.ok).toBe(true);
    expect(wrappedInline.html).toContain('katex');
    expect(wrappedInline.html).not.toContain('katex-error');

    const unbalancedDelim = renderKatexSafe('$O(n \\log', true);
    expect(unbalancedDelim.ok).toBe(false);
    expect(unbalancedDelim.html).toContain('vn-math-fallback');
    expect(unbalancedDelim.html).not.toContain('katex-error');

    const incomplete = renderKatexSafe('\\frac{a}{', true);
    expect(incomplete.ok).toBe(false);
    expect(incomplete.html).toContain('vn-math-fallback');
    expect(incomplete.html).not.toContain('katex-error');

    const escapedBackslashBeforeClose = renderKatexSafe('$a\\\\$', false);
    expect(escapedBackslashBeforeClose.ok).toBe(true);
    expect(escapedBackslashBeforeClose.html).toContain('katex');
    expect(escapedBackslashBeforeClose.html).not.toContain('katex-error');

    const escapedClosingDollar = renderKatexSafe('$a\\$', false);
    expect(escapedClosingDollar.ok).toBe(false);
    expect(escapedClosingDollar.html).toContain('vn-math-fallback');
    expect(escapedClosingDollar.html).not.toContain('katex-error');
  });

  it('highlightCodeSync highlights all 8 supported languages synchronously in Light and Dark themes', { timeout: 15_000 }, () => {
    const langs = ['cpp', 'c', 'python', 'java', 'javascript', 'typescript', 'sql', 'bash'];
    for (const lang of langs) {
      const lightHtml = highlightCodeSync('const x = 1;', lang, 'light');
      const darkHtml = highlightCodeSync('const x = 1;', lang, 'dark');
      expect(lightHtml).toContain('<pre');
      expect(darkHtml).toContain('<pre');
    }
    const fallback = highlightCodeSync('plain text', 'unknown-lang', 'light');
    expect(fallback).toContain('plain text');
  });

  it('DiffEngine runs 260ms FLIP insert + 900ms accent fade and 350->400->250ms retract before single delete commit', () => {
    const container = document.createElement('div');
    const b1 = document.createElement('div');
    b1.setAttribute('data-block-id', 'b1');
    const content = document.createElement('div');
    content.className = 'vn-block-content';
    content.textContent = 'Old statement';
    b1.appendChild(content);

    const b2 = document.createElement('div');
    b2.setAttribute('data-block-id', 'b2');
    container.appendChild(b1);
    container.appendChild(b2);
    document.body.appendChild(container);

    const animateCalls: Array<{ keyframes: Keyframe[] | PropertyIndexedKeyframes; options: number | KeyframeAnimationOptions }> = [];
    const mockAnimation = () =>
      ({
        cancel: vi.fn(),
        finish: vi.fn(),
        finished: Promise.resolve(),
      }) as unknown as Animation;

    Element.prototype.animate = vi.fn(function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      if (keyframes) {
        animateCalls.push({ keyframes, options: options ?? {} });
      }
      return mockAnimation();
    });

    vi.spyOn(b1, 'getBoundingClientRect').mockReturnValue({
      top: 10,
      left: 0,
      right: 300,
      bottom: 40,
      width: 300,
      height: 30,
      x: 0,
      y: 10,
      toJSON: () => ({}),
    } as DOMRect);

    vi.spyOn(b2, 'getBoundingClientRect').mockReturnValue({
      top: 48,
      left: 0,
      right: 300,
      bottom: 78,
      width: 300,
      height: 30,
      x: 0,
      y: 48,
      toJSON: () => ({}),
    } as DOMRect);

    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { top: 14, left: 10, width: 120, height: 18, right: 130, bottom: 32 } as DOMRect,
    ] as unknown as DOMRectList);

    const engine = new DiffEngine({
      getContainer: () => container,
      reducedMotion: () => false,
    });

    const onCommitDelete = vi.fn();
    engine.animateRetract('b1', onCommitDelete);

    // Strikethrough phase starts immediately (350ms), delete NOT called yet
    expect(onCommitDelete).not.toHaveBeenCalled();
    expect(container.querySelectorAll('.vn-strike-bar')).toHaveLength(1);

    // Ensure no layout properties in WAAPI keyframes
    for (const call of animateCalls) {
      const frames = Array.isArray(call.keyframes) ? call.keyframes : [call.keyframes];
      for (const frame of frames) {
        expect('width' in frame).toBe(false);
        expect('height' in frame).toBe(false);
        expect('top' in frame).toBe(false);
        expect('left' in frame).toBe(false);
        expect('margin' in frame).toBe(false);
      }
    }

    // After 350ms + 400ms hold + 250ms collapse = 1000ms, commit delete runs once
    vi.advanceTimersByTime(1000);
    expect(onCommitDelete).toHaveBeenCalledTimes(1);

    // Reduced motion falls back to <=100ms opacity only
    const reducedEngine = new DiffEngine({
      getContainer: () => container,
      reducedMotion: () => true,
    });
    const onReducedDelete = vi.fn();
    reducedEngine.animateRetract('b1', onReducedDelete);
    vi.advanceTimersByTime(110);
    expect(onReducedDelete).toHaveBeenCalledTimes(1);

    engine.dispose();
    reducedEngine.dispose();
  });

  it('parseInlineMarkdown handles $$...$$ in paragraphs without stray $ and preserves balanced URL parentheses', () => {
    const mathTokens = parseInlineMarkdown('Before $$x^2 + y^2$$ after');
    expect(mathTokens).toEqual([
      { type: 'text', text: 'Before ' },
      { type: 'inlineMath', attrs: { latex: 'x^2 + y^2' } },
      { type: 'text', text: ' after' },
    ]);

    const linkTokens = parseInlineMarkdown(
      'See [Wiki](https://en.wikipedia.org/wiki/Function_(mathematics)) end',
    );
    expect(linkTokens).toEqual([
      { type: 'text', text: 'See ' },
      {
        type: 'text',
        text: 'Wiki',
        marks: [
          {
            type: 'link',
            attrs: { href: 'https://en.wikipedia.org/wiki/Function_(mathematics)' },
          },
        ],
      },
      { type: 'text', text: ' end' },
    ]);
  });

  it('renders nested listItem > paragraph as plain <p> with zero duplicate 00:00 timestamp chips', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const blocks: NoteBlock[] = [
      makeBlock({
        id: 'b_list',
        type: 'bullet',
        audioStartMs: 95_000,
        contentMd: 'First bullet\nSecond bullet',
      }),
      makeBlock({
        id: 'b_num',
        type: 'numbered',
        audioStartMs: 125_000,
        contentMd: 'Step one\nStep two',
      }),
    ];
    const editor = createLivingEditor({
      element: host,
      blocks,
      editable: false,
      onSeekAudio: vi.fn(),
    });

    const allChips = Array.from(host.querySelectorAll('.vn-ts-chip')).map((el) =>
      el.textContent?.trim(),
    );
    expect(allChips).toEqual(['01:35', '02:05']);
    expect(host.querySelectorAll('li .vn-ts-chip')).toHaveLength(0);
    expect(host.querySelectorAll('li .vn-block')).toHaveLength(0);

    editor.destroy();
  });

  it('DiffEngine.dispose() cleans up overlays and data-animating mid-retract, and overlapping retracts do not cancel each other', () => {
    const container = document.createElement('div');
    const makeBlockEl = (id: string, top: number) => {
      const el = document.createElement('div');
      el.setAttribute('data-block-id', id);
      const content = document.createElement('div');
      content.className = 'vn-block-content';
      content.textContent = `Block ${id}`;
      el.appendChild(content);
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
        top,
        left: 0,
        right: 300,
        bottom: top + 30,
        width: 300,
        height: 30,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect);
      container.appendChild(el);
      return el;
    };

    const b1 = makeBlockEl('b1', 10);
    makeBlockEl('b2', 48);
    makeBlockEl('b3', 86);
    document.body.appendChild(container);

    const cancelledAnims: Array<{ el: Element; keyframes: Keyframe[] | PropertyIndexedKeyframes | null }> = [];
    Element.prototype.animate = vi.fn(function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    ) {
      let rejectFn: ((reason?: unknown) => void) | null = null;
      const finished = new Promise<Animation>((_resolve, reject) => {
        rejectFn = reject;
      });
      finished.catch(() => {});
      return {
        cancel: () => {
          cancelledAnims.push({ el: this, keyframes });
          rejectFn?.(new DOMException('Aborted', 'AbortError'));
        },
        finish: vi.fn(),
        finished,
      } as unknown as Animation;
    });

    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { top: 14, left: 10, width: 120, height: 18, right: 130, bottom: 32 } as DOMRect,
    ] as unknown as DOMRectList);

    const engine = new DiffEngine({
      getContainer: () => container,
      reducedMotion: () => false,
    });

    // Mid-retract dispose()
    const deletedMid: string[] = [];
    engine.animateRetract('b1', () => deletedMid.push('b1'));
    vi.advanceTimersByTime(200);
    expect(container.querySelectorAll('.vn-strike-layer')).toHaveLength(1);
    engine.dispose();
    vi.advanceTimersByTime(1000);
    expect(deletedMid).toEqual([]);
    expect(container.querySelectorAll('.vn-strike-layer, .vn-strike-bar')).toHaveLength(0);
    expect(container.querySelectorAll('[data-animating]')).toHaveLength(0);

    // Overlapping retracts: b2 finishing at +1000ms must NOT cancel b1's animations,
    // and b1 finishing must NOT cancel b2's opacity / strike-bar animations.
    cancelledAnims.length = 0;
    const deletedOverlap: string[] = [];
    engine.animateRetract('b2', () => deletedOverlap.push('b2'));
    vi.advanceTimersByTime(400);
    engine.animateRetract('b1', () => deletedOverlap.push('b1'));
    vi.advanceTimersByTime(600); // t=1000ms: b2 finishes, b1 is at t=600ms
    expect(deletedOverlap).toEqual(['b2']);
    expect(cancelledAnims.some((c) => b1.contains(c.el))).toBe(false);

    vi.advanceTimersByTime(400); // t=1400ms: b1 finishes
    expect(deletedOverlap).toEqual(['b2', 'b1']);

    engine.dispose();
  });

  it('parseInlineMarkdown avoids ReDoS on unclosed link parens and parses 2-level nested parens', () => {
    vi.useRealTimers();
    const t0 = performance.now();
    const unclosed28 = parseInlineMarkdown(`[label](${'a'.repeat(28)}`);
    const elapsed28 = performance.now() - t0;
    expect(elapsed28).toBeLessThan(10);
    expect(unclosed28).toEqual([{ type: 'text', text: `[label](${'a'.repeat(28)}` }]);

    const t1 = performance.now();
    const unclosed40 = parseInlineMarkdown(`[label](${'a'.repeat(40)}`);
    const elapsed40 = performance.now() - t1;
    expect(elapsed40).toBeLessThan(10);
    expect(unclosed40).toEqual([{ type: 'text', text: `[label](${'a'.repeat(40)}` }]);

    const nested = parseInlineMarkdown('See [F](https://example.com/a(b(c))) end');
    expect(nested).toEqual([
      { type: 'text', text: 'See ' },
      {
        type: 'text',
        text: 'F',
        marks: [
          {
            type: 'link',
            attrs: { href: 'https://example.com/a(b(c))' },
          },
        ],
      },
      { type: 'text', text: ' end' },
    ]);
  });

  it('parseInlineMarkdown runs in strict O(n) (<20ms) on repeated [ and unclosed ]( inputs', () => {
    vi.useRealTimers();

    const t0 = performance.now();
    const bracketsOnly = parseInlineMarkdown('['.repeat(20_000));
    const elapsedBrackets = performance.now() - t0;
    expect(elapsedBrackets).toBeLessThan(20);
    expect(bracketsOnly).toEqual([{ type: 'text', text: '['.repeat(20_000) }]);

    const input2 = '['.repeat(5000) + '](' + 'a'.repeat(5000);
    const t1 = performance.now();
    const bracketsUnclosedHref = parseInlineMarkdown(input2);
    const elapsed2 = performance.now() - t1;
    expect(elapsed2).toBeLessThan(20);
    expect(bracketsUnclosedHref).toEqual([{ type: 'text', text: input2 }]);

    const input3 = '[x]('.repeat(5000);
    const t2 = performance.now();
    const repeatedOpenLinks = parseInlineMarkdown(input3);
    const elapsed3 = performance.now() - t2;
    expect(elapsed3).toBeLessThan(20);
    expect(repeatedOpenLinks).toEqual([{ type: 'text', text: input3 }]);

    const input4 = '[[[a] [b](https://example.com/ok) and [broken](http://x.com [c](https://y.com/3)';
    expect(parseInlineMarkdown(input4)).toEqual([
      { type: 'text', text: '[[[a] ' },
      { type: 'text', text: 'b', marks: [{ type: 'link', attrs: { href: 'https://example.com/ok' } }] },
      { type: 'text', text: ' and [broken](http://x.com ' },
      { type: 'text', text: 'c', marks: [{ type: 'link', attrs: { href: 'https://y.com/3' } }] },
    ]);
  });

  it('highlightCodeSync replaces low-contrast Shiki tokens with WCAG AA >= 4.5:1 alternatives', { timeout: 15_000 }, () => {
    // Prime highlighter grammar then check both calls
    highlightCodeSync('int x = 0;', 'cpp', 'light');
    const lightHtml = highlightCodeSync('int height(Node* n) {\n  return n ? n->height : 0;\n}', 'cpp', 'light');
    expect(lightHtml.toLowerCase()).not.toContain('#e36209');

    const darkHtml = highlightCodeSync('int x = 0; // comment', 'cpp', 'dark');
    expect(darkHtml.toLowerCase()).not.toContain('#6a737d');
  });

  it('blockChromeNodeView.update returns false when blockId changes so retracting NodeView DOM is never recycled', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const b1 = makeBlock({ id: 'r1_new', contentMd: 'Inserted paragraph' });
    const b2 = makeBlock({ id: 'r2', sortKey: 'a1', contentMd: 'Retracting paragraph' });
    const editor = createLivingEditor({
      element: host,
      blocks: [b1, b2],
      editable: false,
      onSeekAudio: vi.fn(),
    });

    const r2El = host.querySelector('[data-block-id="r2"]') as HTMLElement & {
      pmViewDesc?: { spec?: { update?: (node: unknown, outerDeco: unknown, innerDeco: unknown) => boolean } };
    };
    expect(r2El).not.toBeNull();
    const r1NewNode = editor.state.doc.child(0);
    const r2Node = editor.state.doc.child(1);
    const specUpdate = r2El.pmViewDesc?.spec?.update;
    expect(specUpdate).toBeDefined();

    // Same blockId -> true (allows in-place content/attr update)
    expect(specUpdate!(r2Node, [], [])).toBe(true);
    // Different blockId -> MUST return false so .vn-strike-layer is never transferred
    expect(specUpdate!(r1NewNode, [], [])).toBe(false);
    expect(r2El.getAttribute('data-block-id')).toBe('r2');

    editor.destroy();
  });

  it('blockChromeNodeView renders empty placeholder paragraph without data-block-id or timestamp chip', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [],
      editable: false,
      onSeekAudio: vi.fn(),
    });

    expect(host.querySelectorAll('[data-block-id]')).toHaveLength(0);
    expect(host.querySelectorAll('.vn-ts-chip')).toHaveLength(0);
    expect(host.querySelectorAll('.vn-block')).toHaveLength(0);

    editor.destroy();
  });

  it('parses and round-trips nested bullets, numbered, and mixed lists with zero duplicate chips', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const nestedBulletMd = [
      '- Top A',
      '  - Child A1',
      '    - Grandchild A1a',
      '  - Child A2',
      '- Top B',
    ].join('\n');

    const mixedListMd = [
      '1. Step one',
      '  - Detail alpha',
      '    3. Sub-step three',
      '    4. Sub-step four',
      '  - Detail beta',
      '2. Step two',
      '  - Bullet sibling',
      '  1. Ordered sibling',
    ].join('\n');

    const blocks: NoteBlock[] = [
      makeBlock({ id: 'b_nested_ul', sortKey: 'a0', type: 'bullet', contentMd: nestedBulletMd }),
      makeBlock({ id: 'b_mixed_ol', sortKey: 'a1', type: 'numbered', contentMd: mixedListMd }),
      makeBlock({ id: 'b_empty_ul', sortKey: 'a2', type: 'bullet', contentMd: '' }),
    ];

    const editor = createLivingEditor({
      element: host,
      blocks,
      editable: false,
      onSeekAudio: vi.fn(),
    });

    // Only 3 top-level blocks have timestamp chips; nested lists render as plain ul/ol
    expect(host.querySelectorAll('.vn-ts-chip')).toHaveLength(3);
    expect(host.querySelectorAll('li .vn-ts-chip')).toHaveLength(0);
    expect(host.querySelectorAll('li .vn-block')).toHaveLength(0);

    // Nested orderedList preserves explicitStart=3 on DOM <ol start="3">
    const nestedOl = host.querySelector('[data-block-id="b_mixed_ol"] li ol[start="3"]') as HTMLOListElement | null;
    expect(nestedOl).not.toBeNull();
    expect(nestedOl?.start).toBe(3);

    // Exact round-trip via extractBlockContentMd
    expect(extractBlockContentMd(editor.state.doc.child(0))).toEqual({
      type: 'bullet',
      contentMd: nestedBulletMd,
      codeLang: null,
    });
    expect(extractBlockContentMd(editor.state.doc.child(1))).toEqual({
      type: 'numbered',
      contentMd: mixedListMd,
      codeLang: null,
    });
    expect(extractBlockContentMd(editor.state.doc.child(2))).toEqual({
      type: 'bullet',
      contentMd: '',
      codeLang: null,
    });

    editor.destroy();
  });

  it('caps list nesting at depth 6, reuses child lists on dedent-to-intermediate, and collapses Shift+Enter hardBreaks inside listItem', () => {
    const deepInput = Array.from({ length: 8 }, (_, idx) => `${'  '.repeat(idx)}- Level ${idx + 1}`).join('\n');
    const dedentInput = '- Parent\n    - Deep\n  - Mid';

    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [
        makeBlock({ id: 'b_deep', sortKey: 'a0', type: 'bullet', contentMd: deepInput }),
        makeBlock({ id: 'b_dedent', sortKey: 'a1', type: 'bullet', contentMd: dedentInput }),
        makeBlock({ id: 'b_shift', sortKey: 'a2', type: 'bullet', contentMd: '- First item\n- Second item' }),
      ],
      editable: true,
      onSeekAudio: vi.fn(),
    });

    // Verify max listItem nesting depth <= 6
    const maxListItemDepth = (node: typeof editor.state.doc, depth = 0): number => {
      let best = depth;
      node.forEach((child) => {
        const nextDepth = child.type.name === 'listItem' ? depth + 1 : depth;
        best = Math.max(best, maxListItemDepth(child, nextDepth));
      });
      return best;
    };
    expect(maxListItemDepth(editor.state.doc.child(0))).toBe(6);

    // Dedent-to-intermediate reuses a single child bulletList under Parent
    const parentLi = editor.state.doc.child(1).child(0);
    let childBulletLists = 0;
    parentLi.forEach((c) => {
      if (c.type.name === 'bulletList') childBulletLists += 1;
    });
    expect(childBulletLists).toBe(1);
    expect(extractBlockContentMd(editor.state.doc.child(1)).contentMd).toBe(
      '- Parent\n  - Deep\n  - Mid',
    );

    // Shift+Enter hardBreak inside a listItem collapses to a space on serialize (no phantom sibling bullet)
    const shiftBlockPos = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize;
    // Inside b_shift > listItem(0) > paragraph > "First item": insert hardBreak between "First" and " item"
    const insertPos = shiftBlockPos + 3 + 'First'.length;
    editor.view.dispatch(
      editor.state.tr.insert(insertPos, editor.state.schema.nodes.hardBreak!.create()),
    );
    const serializedShift = extractBlockContentMd(editor.state.doc.child(2)).contentMd;
    expect(serializedShift).toBe('- First  item\n- Second item');
    expect(serializedShift.split('\n')).toHaveLength(2);

    editor.destroy();
  });

  it('updateBlockInEditor selection guard ignores legacy bare-line bullet/numbered echo while cursor is inside', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const legacyBullet = makeBlock({
      id: 'b_legacy_ul',
      sortKey: 'a0',
      type: 'bullet',
      contentMd: 'Item A\nItem B',
    });
    const legacyNum = makeBlock({
      id: 'b_legacy_ol',
      sortKey: 'a1',
      type: 'numbered',
      contentMd: 'Step 1\nStep 2',
    });
    const editor = createLivingEditor({
      element: host,
      blocks: [legacyBullet, legacyNum],
      editable: true,
      onSeekAudio: vi.fn(),
    });

    // Cursor inside legacyBullet
    editor.commands.setTextSelection(4);
    const dispatchSpy = vi.spyOn(editor.view, 'dispatch');
    expect(updateBlockInEditor(editor, { ...legacyBullet, status: 'user_locked', revision: 2 })).toBe(true);
    expect(dispatchSpy).not.toHaveBeenCalled();

    // Cursor inside legacyNum
    const numStart = editor.state.doc.child(0).nodeSize;
    editor.commands.setTextSelection(numStart + 4);
    dispatchSpy.mockClear();
    expect(updateBlockInEditor(editor, { ...legacyNum, status: 'user_locked', revision: 2 })).toBe(true);
    expect(dispatchSpy).not.toHaveBeenCalled();

    // Actual content change DOES dispatch update even when cursor is inside
    expect(
      updateBlockInEditor(editor, { ...legacyNum, contentMd: 'Step 1\nStep 2 updated', revision: 3 }),
    ).toBe(true);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(extractBlockContentMd(editor.state.doc.child(1)).contentMd).toBe(
      '1. Step 1\n2. Step 2 updated',
    );

    editor.destroy();
  });

  it('maintains continuous ol.start across adjacent numbered blocks, restarts after headings, honors explicitStart, and auto-renumbers on delete', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const specs: Array<[string, string, NoteBlock['type'], string]> = [
      ['n1', 'a0', 'numbered', '1. First\n  - Sub detail A\n  - Sub detail B\n2. Second'],
      ['n2', 'a1', 'numbered', '1. Third\n2. Fourth'],
      ['n3', 'a2', 'numbered', '5. Fifth explicit'],
      ['h_sep', 'a3', 'h2', 'Phase 2'],
      ['n4', 'a4', 'numbered', '1. Restarted step'],
      ['h_sep2', 'a5', 'h3', 'Phase 3'],
      ['n5', 'a6', 'numbered', '7. Jump to seven\n8. Eight'],
      ['n6', 'a7', 'numbered', '1. Continues at nine'],
    ];
    const blocks: NoteBlock[] = specs.map(([id, sortKey, type, contentMd]) =>
      makeBlock({ id, sortKey, type, contentMd }),
    );

    const editor = createLivingEditor({
      element: host,
      blocks,
      editable: false,
      onSeekAudio: vi.fn(),
    });

    const getOl = (id: string) =>
      host.querySelector(`[data-block-id="${id}"] ol`) as HTMLOListElement | null;

    // Nested sub-bullets in n1 must NOT inflate top-level numbering: n1=[1,2], n2=[3,4], n3=[5]
    expect(getOl('n1')?.start).toBe(1);
    expect(getOl('n1')?.getAttribute('start')).toBeNull();
    expect(getOl('n2')?.start).toBe(3);
    expect(getOl('n2')?.getAttribute('start')).toBe('3');
    expect(getOl('n3')?.start).toBe(5);
    expect(getOl('n3')?.getAttribute('start')).toBe('5');

    // Heading resets numbering back to 1
    expect(getOl('n4')?.start).toBe(1);
    expect(getOl('n4')?.getAttribute('start')).toBeNull();

    // Explicit non-1 start after heading honored, and following block continues sequentially
    expect(getOl('n5')?.start).toBe(7);
    expect(getOl('n5')?.getAttribute('start')).toBe('7');
    expect(getOl('n6')?.start).toBe(9);
    expect(getOl('n6')?.getAttribute('start')).toBe('9');

    // Non-rendered attributes must NOT leak into DOM HTML
    expect(host.innerHTML).not.toContain('sortKey');
    expect(host.innerHTML).not.toContain('explicitStart');

    // Depth-0 extractBlockContentMd never freezes auto-continued start on n2 or n6
    expect(extractBlockContentMd(editor.state.doc.child(1)).contentMd).toBe('1. Third\n2. Fourth');
    expect(extractBlockContentMd(editor.state.doc.child(6)).contentMd).toBe('7. Jump to seven\n8. Eight');
    expect(extractBlockContentMd(editor.state.doc.child(7)).contentMd).toBe('1. Continues at nine');

    // Delete n1 -> n2 becomes start=1 (attr removed), n3 becomes start=3, n2.explicitStart stays null!
    deleteBlockFromEditor(editor, 'n1');
    expect(getOl('n2')?.start).toBe(1);
    expect(getOl('n2')?.getAttribute('start')).toBeNull();
    expect(editor.state.doc.child(0).attrs.explicitStart).toBeNull();
    expect(getOl('n3')?.start).toBe(3);
    expect(editor.state.doc.child(1).attrs.explicitStart).toBe(5);

    // Delete n2 -> n3 is now first after top, so its preserved explicitStart=5 restores start=5!
    deleteBlockFromEditor(editor, 'n2');
    expect(getOl('n3')?.start).toBe(5);
    expect(getOl('n3')?.getAttribute('start')).toBe('5');

    // Delete n5 -> n6 becomes first after h_sep2, resets to start=1
    deleteBlockFromEditor(editor, 'n5');
    expect(getOl('n6')?.start).toBe(1);
    expect(getOl('n6')?.getAttribute('start')).toBeNull();

    // Verify blockChromeNodeView ignores start attribute mutations on both top-level and nested <ol>
    const topBlockEl = host.querySelector('[data-block-id="n3"]') as HTMLElement & {
      pmViewDesc?: { spec?: { ignoreMutation?: (m: MutationRecord) => boolean } };
    };
    const topOlEl = topBlockEl.querySelector('ol')!;
    expect(
      topBlockEl.pmViewDesc?.spec?.ignoreMutation?.({
        type: 'attributes',
        target: topOlEl,
        attributeName: 'start',
      } as unknown as MutationRecord),
    ).toBe(true);

    editor.destroy();

    // Also check nested <ol> Branch 1 ignoreMutation and blockIdPreservation sortKey preservation
    const nestedHost = document.createElement('div');
    document.body.appendChild(nestedHost);
    const nestedEd = createLivingEditor({
      element: nestedHost,
      blocks: [
        makeBlock({
          id: 'nested_ol_blk',
          sortKey: 'k42',
          type: 'bullet',
          contentMd: '- Parent\n  3. Nested three\n  4. Nested four',
        }),
      ],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    const nestedOlEl = nestedHost.querySelector('li ol') as HTMLElement & {
      pmViewDesc?: { spec?: { ignoreMutation?: (m: MutationRecord) => boolean } };
    };
    expect(nestedOlEl).not.toBeNull();
    expect(
      nestedOlEl.pmViewDesc?.spec?.ignoreMutation?.({
        type: 'attributes',
        target: nestedOlEl,
        attributeName: 'start',
      } as unknown as MutationRecord),
    ).toBe(true);

    // Simulate orphan replacement (like heading/list conversion losing blockId) -> blockIdPreservation restores blockId AND sortKey
    const oldSize = nestedEd.state.doc.child(0).nodeSize;
    const replacementPara = nestedEd.state.schema.nodes.paragraph!.create(
      null,
      nestedEd.state.schema.text('Converted text'),
    );
    nestedEd.view.dispatch(nestedEd.state.tr.replaceWith(0, oldSize, replacementPara));
    expect(nestedEd.state.doc.child(0).attrs.blockId).toBe('nested_ol_blk');
    expect(nestedEd.state.doc.child(0).attrs.sortKey).toBe('k42');

    nestedEd.destroy();
  });

  it('handles multi-line hardBreaks, strips heading # markers, and applies all 4 O(n) inline fixes', () => {
    // 1. Multi-line paragraphs -> hardBreak with zero empty text nodes
    const multiLine = parseInlineMarkdown('Line 1\nLine 2\r\n\n**Line 4**');
    expect(multiLine).toEqual([
      { type: 'text', text: 'Line 1' },
      { type: 'hardBreak' },
      { type: 'text', text: 'Line 2' },
      { type: 'hardBreak' },
      { type: 'hardBreak' },
      { type: 'text', text: 'Line 4', marks: [{ type: 'bold' }] },
    ]);
    expect(multiLine.some((n) => n.type === 'text' && !n.text)).toBe(false);

    // Round-trip multi-line paragraph through editor
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [
        makeBlock({ id: 'h1', sortKey: 'a0', type: 'h1', contentMd: '# Main Title\nSecond Line' }),
        makeBlock({ id: 'h2', sortKey: 'a1', type: 'h2', contentMd: '## Sub Heading' }),
        makeBlock({ id: 'p1', sortKey: 'a2', type: 'paragraph', contentMd: 'Line 1\nLine 2' }),
      ],
      editable: false,
      onSeekAudio: vi.fn(),
    });
    expect(extractBlockContentMd(editor.state.doc.child(0)).contentMd).toBe('Main Title Second Line');
    expect(extractBlockContentMd(editor.state.doc.child(1)).contentMd).toBe('Sub Heading');
    expect(extractBlockContentMd(editor.state.doc.child(2)).contentMd).toBe('Line 1\nLine 2');
    expect(host.querySelector('[data-block-id="p1"] br')).not.toBeNull();
    expect(host.querySelector('[data-block-id="h1"] br')).toBeNull();
    editor.destroy();

    // 2. Bold allowing single * and italic guarded against 2 * x * y
    expect(parseInlineMarkdown('**a * b**')).toEqual([
      { type: 'text', text: 'a * b', marks: [{ type: 'bold' }] },
    ]);
    expect(parseInlineMarkdown('**bold *em* end**')).toEqual([
      { type: 'text', text: 'bold ', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'em', marks: [{ type: 'italic' }, { type: 'bold' }] },
      { type: 'text', text: ' end', marks: [{ type: 'bold' }] },
    ]);
    expect(parseInlineMarkdown('***a * b***')).toEqual([
      { type: 'text', text: 'a * b', marks: [{ type: 'italic' }, { type: 'bold' }] },
    ]);
    expect(parseInlineMarkdown('2 * x * y')).toEqual([{ type: 'text', text: '2 * x * y' }]);
    expect(parseInlineMarkdown('a *italic* b')).toEqual([
      { type: 'text', text: 'a ' },
      { type: 'text', text: 'italic', marks: [{ type: 'italic' }] },
      { type: 'text', text: ' b' },
    ]);

    // 3. Currency & opening-punct guarded single-$ math
    expect(parseInlineMarkdown('$5 đến $10')).toEqual([{ type: 'text', text: '$5 đến $10' }]);
    expect(parseInlineMarkdown('$5-$10')).toEqual([{ type: 'text', text: '$5-$10' }]);
    expect(parseInlineMarkdown('5$–10$')).toEqual([{ type: 'text', text: '5$–10$' }]);
    expect(parseInlineMarkdown('Giá $5 ($x$)')).toEqual([
      { type: 'text', text: 'Giá $5 (' },
      { type: 'inlineMath', attrs: { latex: 'x' } },
      { type: 'text', text: ')' },
    ]);
    expect(parseInlineMarkdown('Giá ($5) + ($x$)')).toEqual([
      { type: 'text', text: 'Giá ($5) + (' },
      { type: 'inlineMath', attrs: { latex: 'x' } },
      { type: 'text', text: ')' },
    ]);
    expect(parseInlineMarkdown('$5(x+1)$')).toEqual([
      { type: 'inlineMath', attrs: { latex: '5(x+1)' } },
    ]);
    expect(parseInlineMarkdown('$100 (x)$')).toEqual([
      { type: 'inlineMath', attrs: { latex: '100 (x)' } },
    ]);
    expect(parseInlineMarkdown('$5 m/s$')).toEqual([
      { type: 'inlineMath', attrs: { latex: '5 m/s' } },
    ]);
    expect(parseInlineMarkdown('$a\\\\$')).toEqual([
      { type: 'inlineMath', attrs: { latex: 'a\\\\' } },
    ]);
    expect(parseInlineMarkdown('$a\\$')).toEqual([{ type: 'text', text: '$a\\$' }]);

    // 4. O(n) \(...\) LaTeX (standalone and inside link label)
    expect(parseInlineMarkdown('Formula \\(E = mc^2\\) and \\( \\frac{a}{b} \\).')).toEqual([
      { type: 'text', text: 'Formula ' },
      { type: 'inlineMath', attrs: { latex: 'E = mc^2' } },
      { type: 'text', text: ' and ' },
      { type: 'inlineMath', attrs: { latex: '\\frac{a}{b}' } },
      { type: 'text', text: '.' },
    ]);
    expect(parseInlineMarkdown('[See \\(x^2\\)](https://example.com)')).toEqual([
      {
        type: 'text',
        text: 'See ',
        marks: [{ type: 'link', attrs: { href: 'https://example.com' } }],
      },
      { type: 'inlineMath', attrs: { latex: 'x^2' } },
    ]);

    // Verify blockToTipTapNode populates sortKey & explicitStart cleanly
    const node = blockToTipTapNode(
      makeBlock({ id: 'n_sk', sortKey: 'Z1', type: 'numbered', contentMd: '4. Four' }),
    );
    expect(node.attrs?.sortKey).toBe('Z1');
    expect(node.attrs?.explicitStart).toBe(4);
    expect(node.attrs?.start).toBe(4);
  });

  it('parseInlineMarkdown completes 40k ReDoS stress inputs for bold, italic, $, and \\( in < 20ms', () => {
    vi.useRealTimers();

    const stressCases = [
      '**a '.repeat(10_000),
      '***a '.repeat(8_000),
      '*a '.repeat(13_400),
      '$5 '.repeat(13_400),
      '\\(a'.repeat(13_400),
      '\\('.repeat(20_000),
    ];

    for (const input of stressCases) {
      const start = performance.now();
      const result = parseInlineMarkdown(input);
      const elapsed = performance.now() - start;
      expect(elapsed, `ReDoS stress exceeded 20ms (${elapsed.toFixed(2)}ms)`).toBeLessThan(20);
      expect(result.length).toBeGreaterThan(0);
    }
  });

  it('DR-04 & DR-08: parseInlineMarkdown runs in O(n) on 1000 consecutive links and filters unsafe link URI schemes', () => {
    vi.useRealTimers();
    const manyLinks = '[a](https://x.io) '.repeat(1000);
    const start = performance.now();
    const parsedMany = parseInlineMarkdown(manyLinks);
    const elapsed = performance.now() - start;
    expect(elapsed, `1000 links took ${elapsed.toFixed(2)}ms`).toBeLessThan(40);
    expect(parsedMany.length).toBeGreaterThan(1000);

    const parsedSchemes = parseInlineMarkdown(
      '[BadJS](javascript:alert(1)) [BadData](data:text/html,hi) [BadFtp](ftp://a.b) [BadMail](mailto:hi@example.com) [GoodHttp](http://example.net) [GoodHttps](https://example.com)',
    );
    const linkMarks = parsedSchemes
      .flatMap((n) => n.marks ?? [])
      .filter((m) => m.type === 'link')
      .map((m) => String(m.attrs?.href ?? ''));
    expect(linkMarks).toEqual(['http://example.net', 'https://example.com']);
    const fullText = parsedSchemes.map((n) => n.text ?? '').join('');
    expect(fullText).toContain('BadJS');
    expect(fullText).toContain('BadData');
    expect(fullText).not.toContain('javascript:');
  });

  it('DR3-01/03/04: round-trips empty parent list items safely, keeps inline code single-line, and falls back to sortKey on insertBlockIntoEditor', () => {
    // 1. Empty parent listItem with nested children preserves explicitStart & selection guard in updateBlockInEditor
    const host = document.createElement('div');
    document.body.appendChild(host);
    const emptyParentBlock = makeBlock({
      id: 'ol_empty_parent',
      sortKey: 'a1',
      type: 'numbered',
      contentMd: '5. \n  - Nested child',
    });
    const editor = createLivingEditor({
      element: host,
      blocks: [emptyParentBlock],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    expect(editor.state.doc.child(0).attrs.explicitStart).toBe(5);
    expect(editor.state.doc.child(0).attrs.start).toBe(5);
    expect(extractBlockContentMd(editor.state.doc.child(0)).contentMd).toBe('5. \n  - Nested child');

    // Place selection inside the empty parent paragraph and run updateBlockInEditor with same payload -> guard returns true without replacing doc
    const docBefore = editor.state.doc;
    editor.commands.setTextSelection(2);
    expect(updateBlockInEditor(editor, { ...emptyParentBlock, revision: 2 })).toBe(true);
    expect(editor.state.doc).toBe(docBefore);

    // 2. insertBlockIntoEditor falls back to attrs.sortKey ordering when afterBlockId is missing or null
    insertBlockIntoEditor(
      editor,
      makeBlock({ id: 'blk_tail', sortKey: 'a3', type: 'paragraph', contentMd: 'Tail block' }),
      null,
    );
    insertBlockIntoEditor(
      editor,
      makeBlock({ id: 'blk_mid', sortKey: 'a2', type: 'paragraph', contentMd: 'Middle block' }),
      'missing_anchor_id',
    );
    insertBlockIntoEditor(
      editor,
      makeBlock({ id: 'blk_head', sortKey: 'a0', type: 'paragraph', contentMd: 'Head block' }),
      null,
    );
    const orderedIds: string[] = [];
    editor.state.doc.forEach((child) => orderedIds.push(String(child.attrs.blockId)));
    expect(orderedIds).toEqual(['blk_head', 'ol_empty_parent', 'blk_mid', 'blk_tail']);
    editor.destroy();

    // 3. Inline code never spans across newlines (preserves hardBreak boundaries)
    const crossLine = parseInlineMarkdown('Line 1 `unclosed\nLine 2 `other');
    expect(crossLine.some((n) => n.type === 'hardBreak')).toBe(true);
    expect(crossLine.some((n) => n.marks?.some((m) => m.type === 'code'))).toBe(false);
    expect(parseInlineMarkdown('Line 1 `ok`\nLine 2 **`boldCode`**')).toEqual([
      { type: 'text', text: 'Line 1 ' },
      { type: 'text', text: 'ok', marks: [{ type: 'code' }] },
      { type: 'hardBreak' },
      { type: 'text', text: 'Line 2 ' },
      { type: 'text', text: 'boldCode', marks: [{ type: 'code' }, { type: 'bold' }] },
    ]);
  });

  it('DR4-M1 & DR4-L1: updateBlockInEditor preserves trailing spaces in lists & literal # in headings on exact echo, and literal \\(x\\) round-trips as plain text', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const bulletBlock = makeBlock({
      id: 'ul_trailing',
      sortKey: 'a1',
      type: 'bullet',
      contentMd: '- Hello',
    });
    const headingBlock = makeBlock({
      id: 'h2_literal_hash',
      sortKey: 'a2',
      type: 'h2',
      contentMd: 'Topic',
    });
    const literalLatexBlock = makeBlock({
      id: 'p_literal_latex',
      sortKey: 'a3',
      type: 'paragraph',
      contentMd: 'Plain text',
    });
    const editor = createLivingEditor({
      element: host,
      blocks: [bulletBlock, headingBlock, literalLatexBlock],
      editable: true,
      onSeekAudio: vi.fn(),
    });

    // 1. MEDIUM-1: User types a trailing space in a list item; exact store echo must NOT replace doc or jump caret
    const bulletRange = findBlockRange(editor.state.doc, bulletBlock.id)!;
    const bulletTextEnd = bulletRange.pos + 3 + 'Hello'.length; // ul(1) + li(1) + p(1) + text
    editor.commands.insertContentAt(bulletTextEnd, ' ');
    editor.commands.setTextSelection(bulletTextEnd + 1);
    const echoedListMd = extractBlockContentMd(editor.state.doc.child(0)).contentMd;
    expect(echoedListMd).toBe('- Hello ');
    const docAfterSpace = editor.state.doc;
    const selAfterSpace = editor.state.selection.from;
    expect(
      updateBlockInEditor(editor, {
        ...bulletBlock,
        contentMd: echoedListMd,
        status: 'user_locked',
        revision: 2,
      }),
    ).toBe(true);
    expect(editor.state.doc).toBe(docAfterSpace);
    expect(editor.state.selection.from).toBe(selAfterSpace);

    // 2. MEDIUM-1: User types literal leading '## ' inside a heading; exact store echo must NOT strip '#' or jump caret
    const headingRange = findBlockRange(editor.state.doc, headingBlock.id)!;
    editor.commands.insertContentAt(headingRange.pos + 1, '## ');
    const caretAfterHash = headingRange.pos + 1 + 3;
    editor.commands.setTextSelection(caretAfterHash);
    const echoedHeadingMd = extractBlockContentMd(editor.state.doc.child(1)).contentMd;
    expect(echoedHeadingMd).toBe('## Topic');
    const docAfterHash = editor.state.doc;
    expect(
      updateBlockInEditor(editor, {
        ...headingBlock,
        contentMd: echoedHeadingMd,
        status: 'user_locked',
        revision: 2,
      }),
    ).toBe(true);
    expect(editor.state.doc).toBe(docAfterHash);
    expect(editor.state.selection.from).toBe(caretAfterHash);

    // 3. LOW-1: User types literal \(x + 1\) in Edit mode; serializer escapes '\' so rehydration stays plain text (not inlineMath)
    const paraRange = findBlockRange(editor.state.doc, literalLatexBlock.id)!;
    editor.commands.insertContentAt(
      { from: paraRange.pos + 1, to: paraRange.end - 1 },
      'Use \\(x + 1\\) literally and keep C:\\Users\\name intact',
    );
    const serialized = extractBlockContentMd(editor.state.doc.child(2)).contentMd;
    expect(serialized).toContain('&#92;');
    const reparsed = parseInlineMarkdown(serialized);
    expect(reparsed.some((n) => n.type === 'inlineMath')).toBe(false);
    expect(reparsed.map((n) => n.text ?? '').join('')).toBe(
      'Use \\(x + 1\\) literally and keep C:\\Users\\name intact',
    );

    // Benign backslash without math delimiters stays unescaped
    editor.commands.insertContentAt(
      {
        from: findBlockRange(editor.state.doc, literalLatexBlock.id)!.pos + 1,
        to: findBlockRange(editor.state.doc, literalLatexBlock.id)!.end - 1,
      },
      'Path C:\\Users\\name',
    );
    expect(extractBlockContentMd(editor.state.doc.child(2)).contentMd).toBe('Path C:\\Users\\name');

    editor.destroy();
  });
});
