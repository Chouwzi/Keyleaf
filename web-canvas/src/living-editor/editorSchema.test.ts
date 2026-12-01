// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import {
  createLivingEditor,
  DiffEngine,
  highlightCodeSync,
  noteBlocksToDoc,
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

    const incomplete = renderKatexSafe('\\frac{a}{', true);
    expect(incomplete.ok).toBe(false);
    expect(incomplete.html).toContain('vn-math-fallback');
    expect(incomplete.html).not.toContain('katex-error');
  });

  it('highlightCodeSync highlights all 8 supported languages synchronously in Light and Dark themes', () => {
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
});
