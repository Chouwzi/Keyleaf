// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import {
  createLivingEditor,
  DiffEngine,
  highlightCodeSync,
  noteBlocksToDoc,
  parseInlineMarkdown,
  renderKatexSafe,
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
});
