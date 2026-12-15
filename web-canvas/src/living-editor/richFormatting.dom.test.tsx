// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Editor } from '@tiptap/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportPcLectureMarkdown } from '../shared/noteFormatting';
import type { ApplyPatchOpsPayload, Lecture, NoteBlock } from '../bridge-client/types';
import { countListItemAncestors, EditFormattingBar } from './EditFormattingBar';
import { HighlightMark, HIGHLIGHT_COLORS } from './extensions/HighlightMark';
import {
  createLivingEditor,
  extractBlockContentMd,
  LivingEditor,
  parseInlineMarkdown,
} from './index';
import {
  convertTopLevelBlockType,
  getTopLevelBlockConversionState,
} from './sync/blockTypeConvert';
import { RichInlineText } from './visual/RichInlineText';

const EDITOR_CSS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../styles/editor.css',
);

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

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

afterEach(() => {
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
  vi.restoreAllMocks();
});

describe('Task 2: Rich inline formatting, HighlightMark, RichInlineText, EditFormattingBar & export', () => {
  it('exports HighlightMark and all 5 semantic highlight colors', () => {
    expect(HighlightMark.name).toBe('highlight');
    expect(HIGHLIGHT_COLORS).toEqual(['amber', 'blue', 'green', 'rose', 'purple']);
  });

  it('parseInlineMarkdown parses semantic highlights, legacy <mark>, strike, underline, and nested bold highlight', () => {
    expect(parseInlineMarkdown('==key term==')).toEqual([
      {
        type: 'text',
        text: 'key term',
        marks: [{ type: 'highlight', attrs: { color: 'amber' } }],
      },
    ]);

    expect(parseInlineMarkdown('==[blue]important==')).toEqual([
      {
        type: 'text',
        text: 'important',
        marks: [{ type: 'highlight', attrs: { color: 'blue' } }],
      },
    ]);

    expect(parseInlineMarkdown('==[green]formula==')).toEqual([
      {
        type: 'text',
        text: 'formula',
        marks: [{ type: 'highlight', attrs: { color: 'green' } }],
      },
    ]);

    expect(parseInlineMarkdown('==[rose]trap==')).toEqual([
      {
        type: 'text',
        text: 'trap',
        marks: [{ type: 'highlight', attrs: { color: 'rose' } }],
      },
    ]);

    expect(parseInlineMarkdown('==[purple]concept==')).toEqual([
      {
        type: 'text',
        text: 'concept',
        marks: [{ type: 'highlight', attrs: { color: 'purple' } }],
      },
    ]);

    expect(parseInlineMarkdown('<mark>legacy mark</mark>')).toEqual([
      {
        type: 'text',
        text: 'legacy mark',
        marks: [{ type: 'highlight', attrs: { color: 'amber' } }],
      },
    ]);

    expect(parseInlineMarkdown('~~old~~')).toEqual([
      {
        type: 'text',
        text: 'old',
        marks: [{ type: 'strike' }],
      },
    ]);

    expect(parseInlineMarkdown('<u>note</u>')).toEqual([
      {
        type: 'text',
        text: 'note',
        marks: [{ type: 'underline' }],
      },
    ]);

    expect(parseInlineMarkdown('==**bold highlight**==')).toEqual([
      {
        type: 'text',
        text: 'bold highlight',
        marks: [{ type: 'bold' }, { type: 'highlight', attrs: { color: 'amber' } }],
      },
    ]);

    expect(parseInlineMarkdown('==[green]E = mc^2==')).toEqual([
      {
        type: 'text',
        text: 'E = mc^2',
        marks: [{ type: 'highlight', attrs: { color: 'green' } }],
      },
    ]);
  });

  it('parseInlineMarkdown runs in < 20ms on adversarial == and ~~ inputs', () => {
    const equalsInput = '=='.repeat(10_000);
    const t0 = performance.now();
    const equalsNodes = parseInlineMarkdown(equalsInput);
    const elapsedEquals = performance.now() - t0;
    expect(elapsedEquals).toBeLessThan(20);
    expect(equalsNodes).toEqual([{ type: 'text', text: equalsInput }]);

    const tildesInput = '~~'.repeat(10_000);
    const t1 = performance.now();
    const tildeNodes = parseInlineMarkdown(tildesInput);
    const elapsedTildes = performance.now() - t1;
    expect(elapsedTildes).toBeLessThan(20);
    expect(tildeNodes).toEqual([{ type: 'text', text: tildesInput }]);

    const uInput = '<u>'.repeat(10_000);
    const t2 = performance.now();
    const uNodes = parseInlineMarkdown(uInput);
    const elapsedU = performance.now() - t2;
    expect(elapsedU).toBeLessThan(20);
    expect(uNodes).toEqual([{ type: 'text', text: uInput }]);

    const nestedBrackets = '['.repeat(5_000) + ']'.repeat(5_000);
    const t3 = performance.now();
    const nestedBracketNodes = parseInlineMarkdown(nestedBrackets);
    const elapsedNestedBrackets = performance.now() - t3;
    expect(elapsedNestedBrackets).toBeLessThan(20);
    expect(nestedBracketNodes).toEqual([{ type: 'text', text: nestedBrackets }]);

    const unclosedNestedLinkHighlights = '[==[blue]'.repeat(3_000);
    const t4 = performance.now();
    const unclosedNestedNodes = parseInlineMarkdown(unclosedNestedLinkHighlights);
    const elapsedUnclosedNested = performance.now() - t4;
    expect(elapsedUnclosedNested).toBeLessThan(20);
    expect(unclosedNestedNodes.length).toBeGreaterThan(0);

    const rightToLeftParenStress = '['.repeat(5_000) + 'a' + ']('.repeat(5_000);
    const t5 = performance.now();
    const rightToLeftNodes = parseInlineMarkdown(rightToLeftParenStress);
    const elapsedRightToLeft = performance.now() - t5;
    expect(elapsedRightToLeft).toBeLessThan(20);
    expect(rightToLeftNodes).toEqual([{ type: 'text', text: rightToLeftParenStress }]);
  });

  it('round-trips all rich inline marks through TipTap DOM and extractBlockContentMd', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalMd =
      'Text **bold** *italic* ==highlight== ==[blue]blue== ~~strike~~ <u>under</u> `code` $x^2$ [Docs](https://example.com)';

    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [makeBlock({ id: 'b_rich', type: 'paragraph', contentMd: originalMd })],
      editable: false,
      onSeekAudio: vi.fn(),
    });

    expect(warnSpy).not.toHaveBeenCalled();

    const amberMark = host.querySelector('mark.vn-hl[data-hl-color="amber"]');
    expect(amberMark).not.toBeNull();
    expect(amberMark?.textContent).toBe('highlight');

    const blueMark = host.querySelector('mark.vn-hl[data-hl-color="blue"]');
    expect(blueMark).not.toBeNull();
    expect(blueMark?.textContent).toBe('blue');

    expect(host.querySelector('strong')?.textContent).toBe('bold');
    expect(host.querySelector('em')?.textContent).toBe('italic');
    expect(host.querySelector('s')?.textContent).toBe('strike');
    expect(host.querySelector('u')?.textContent).toBe('under');
    expect(host.querySelector('code')?.textContent).toBe('code');
    expect(host.querySelector('a[href="https://example.com"]')?.textContent).toBe('Docs');

    const extracted = extractBlockContentMd(editor.state.doc.child(0));
    expect(extracted.type).toBe('paragraph');
    expect(extracted.contentMd).toBe(originalMd);

    editor.destroy();
  });

  it('round-trips nested marks (including link outside highlight, URLs with ==, color-named links, and literal [blue] amber highlights) and HighlightMark commands', () => {
    const nestedMd =
      '==**bold highlight**== and [==[blue]Docs==](https://example.com/?t=YWJj==) and ==[rose]<u>tricky</u>==';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [makeBlock({ id: 'b_nested', type: 'paragraph', contentMd: nestedMd })],
      editable: true,
      onSeekAudio: vi.fn(),
    });

    const docsLink = host.querySelector('a[href="https://example.com/?t=YWJj=="]');
    expect(docsLink).not.toBeNull();
    expect(docsLink?.textContent).toBe('Docs');
    const docsMark = host.querySelector('mark.vn-hl[data-hl-color="blue"]');
    expect(docsMark?.textContent).toBe('Docs');
    expect(extractBlockContentMd(editor.state.doc.child(0)).contentMd).toBe(nestedMd);

    // Colored highlights of parenthesized prose must NOT be misparsed as links
    expect(parseInlineMarkdown('==[blue](n log n)==')).toEqual([
      {
        type: 'text',
        text: '(n log n)',
        marks: [{ type: 'highlight', attrs: { color: 'blue' } }],
      },
    ]);
    expect(parseInlineMarkdown('==[rose](important)==')).toEqual([
      {
        type: 'text',
        text: '(important)',
        marks: [{ type: 'highlight', attrs: { color: 'rose' } }],
      },
    ]);

    // Amber-highlighted link whose link text is literally "blue": ==[blue](https://example.com)==
    const amberColorLinkNodes = parseInlineMarkdown('==[blue](https://example.com)==');
    expect(amberColorLinkNodes).toEqual([
      {
        type: 'text',
        text: 'blue',
        marks: [
          { type: 'link', attrs: { href: 'https://example.com' } },
          { type: 'highlight', attrs: { color: 'amber' } },
        ],
      },
    ]);
    const colorLinkHost = document.createElement('div');
    document.body.appendChild(colorLinkHost);
    const colorLinkEditor = createLivingEditor({
      element: colorLinkHost,
      blocks: [
        makeBlock({
          id: 'b_color_link',
          type: 'paragraph',
          contentMd: '==[blue](https://example.com)==',
        }),
      ],
      editable: false,
      onSeekAudio: vi.fn(),
    });
    expect(colorLinkHost.querySelector('mark.vn-hl[data-hl-color="amber"]')?.textContent).toBe(
      'blue',
    );
    expect(colorLinkHost.querySelector('a[href="https://example.com"]')?.textContent).toBe('blue');
    expect(extractBlockContentMd(colorLinkEditor.state.doc.child(0)).contentMd).toBe(
      '[==blue==](https://example.com)',
    );
    colorLinkEditor.destroy();
    colorLinkHost.remove();

    // Literal "[blue] text" highlighted in amber must emit explicit ==[amber][blue] text== and round-trip without turning blue
    const literalHost = document.createElement('div');
    document.body.appendChild(literalHost);
    const literalEditor = createLivingEditor({
      element: literalHost,
      blocks: [makeBlock({ id: 'b_lit', type: 'paragraph', contentMd: '[blue] text' })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    literalEditor.commands.setTextSelection({ from: 1, to: 12 });
    literalEditor.commands.setHighlight({ color: 'amber' });
    const serializedLiteral = extractBlockContentMd(literalEditor.state.doc.child(0)).contentMd;
    expect(serializedLiteral).toBe('==[amber][blue] text==');
    expect(parseInlineMarkdown(serializedLiteral)).toEqual([
      {
        type: 'text',
        text: '[blue] text',
        marks: [{ type: 'highlight', attrs: { color: 'amber' } }],
      },
    ]);
    literalEditor.destroy();
    literalHost.remove();

    // Commands: setHighlight, toggleHighlight, unsetHighlight
    editor.commands.setTextSelection({ from: 1, to: 5 });
    expect(editor.commands.setHighlight({ color: 'purple' })).toBe(true);
    expect(editor.isActive('highlight', { color: 'purple' })).toBe(true);
    expect(editor.commands.unsetHighlight()).toBe(true);
    expect(editor.isActive('highlight')).toBe(false);
    expect(editor.commands.toggleHighlight({ color: 'green' })).toBe(true);
    expect(editor.isActive('highlight', { color: 'green' })).toBe(true);
    expect(editor.commands.toggleHighlight({ color: 'green' })).toBe(true);
    expect(editor.isActive('highlight')).toBe(false);

    // HTML parsing of legacy <mark> and <mark data-hl-color="rose">
    editor.commands.setContent('<p><mark>legacy</mark> <mark data-hl-color="rose">warn</mark></p>');
    expect(host.querySelector('mark.vn-hl[data-hl-color="amber"]')?.textContent).toBe('legacy');
    expect(host.querySelector('mark.vn-hl[data-hl-color="rose"]')?.textContent).toBe('warn');

    editor.destroy();
  });

  it('RichInlineText renders rich inline marks, KaTeX math, safe links, and blocks javascript: links', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <RichInlineText
          className="cell-inline"
          text="==[green]O(n)== ~~wrong~~ <u>key</u> *em* **strong** `fn()` $f(n)$ [Safe](https://example.com) [HttpOk](http://example.org/a) [Bad](javascript:alert(1)) [BadUpper](JAVASCRIPT:void(0)) [BadData](data:text/html,hi)"
        />,
      );
    });

    const wrapper = container.querySelector('.cell-inline');
    expect(wrapper).not.toBeNull();

    const greenMark = container.querySelector('mark.vn-hl[data-hl-color="green"]');
    expect(greenMark?.textContent).toBe('O(n)');
    expect(container.querySelector('s')?.textContent).toBe('wrong');
    expect(container.querySelector('u')?.textContent).toBe('key');
    expect(container.querySelector('em')?.textContent).toBe('em');
    expect(container.querySelector('strong')?.textContent).toBe('strong');
    expect(container.querySelector('code')?.textContent).toBe('fn()');
    expect(container.querySelector('.katex')).not.toBeNull();

    const links = Array.from(container.querySelectorAll('a'));
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute('href')).toBe('https://example.com');
    expect(links[0]?.textContent).toBe('Safe');
    expect(links[1]?.getAttribute('href')).toBe('http://example.org/a');
    expect(links[1]?.textContent).toBe('HttpOk');

    // Unsafe javascript:/data: links render as plain text, never as <a href="...">
    expect(container.innerHTML).not.toContain('javascript:');
    expect(container.innerHTML).not.toContain('data:text/html');
    expect(container.textContent).toContain('Bad');
    expect(container.textContent).toContain('BadUpper');
    expect(container.textContent).toContain('BadData');
  });

  it('LivingEditor shows EditFormattingBar in edit mode, hides it in live mode, and toggles marks without error', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const blocks = [makeBlock({ id: 'b_edit', contentMd: 'Select this word' })];

    // Live mode: EditFormattingBar hidden
    act(() => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={blocks}
          pendingPatch={null}
          mode="live"
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('.vn-edit-toolbar')).toBeNull();

    // Edit mode: EditFormattingBar visible
    act(() => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={blocks}
          pendingPatch={null}
          mode="edit"
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
        />,
      );
    });
    const toolbar = container.querySelector('.vn-edit-toolbar');
    expect(toolbar).not.toBeNull();
    expect(toolbar?.querySelector('button[aria-label="Bold"]')).not.toBeNull();
    expect(toolbar?.querySelector('button[aria-label="Italic"]')).not.toBeNull();
    expect(toolbar?.querySelector('button[aria-label="Underline"]')).not.toBeNull();
    expect(toolbar?.querySelector('button[aria-label="Strikethrough"]')).not.toBeNull();
    expect(toolbar?.querySelector('button[aria-label="Highlight"]')).not.toBeNull();

    // Test direct EditFormattingBar mark toggling on an editor selection
    const editorHost = document.createElement('div');
    document.body.appendChild(editorHost);
    const editor = createLivingEditor({
      element: editorHost,
      blocks: [makeBlock({ id: 'b_sel', contentMd: 'Important concept here' })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    // Select "Important" (positions 1..10 in doc > paragraph > text)
    editor.commands.setTextSelection({ from: 1, to: 10 });

    const barHost = document.createElement('div');
    document.body.appendChild(barHost);
    const barRoot = createRoot(barHost);
    act(() => {
      barRoot.render(<EditFormattingBar editor={editor} />);
    });

    const boldBtn = barHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement;
    const italicBtn = barHost.querySelector('button[aria-label="Italic"]') as HTMLButtonElement;
    const underlineBtn = barHost.querySelector('button[aria-label="Underline"]') as HTMLButtonElement;
    const strikeBtn = barHost.querySelector('button[aria-label="Strikethrough"]') as HTMLButtonElement;
    const highlightBtn = barHost.querySelector('button[aria-label="Highlight"]') as HTMLButtonElement;

    act(() => {
      boldBtn.click();
      italicBtn.click();
      underlineBtn.click();
      strikeBtn.click();
    });
    expect(editor.isActive('bold')).toBe(true);
    expect(editor.isActive('italic')).toBe(true);
    expect(editor.isActive('underline')).toBe(true);
    expect(editor.isActive('strike')).toBe(true);
    expect(editorHost.querySelector('strong')?.textContent).toBe('Important');
    expect(editorHost.querySelector('em')?.textContent).toBe('Important');
    expect(editorHost.querySelector('u')?.textContent).toBe('Important');
    expect(editorHost.querySelector('s')?.textContent).toBe('Important');

    act(() => {
      highlightBtn.click();
    });
    expect(editor.isActive('highlight')).toBe(true);
    expect(editorHost.querySelector('mark.vn-hl[data-hl-color="amber"]')?.textContent).toBe(
      'Important',
    );
    // Highlight button reflects active highlight color and is excluded from the generic [data-active] !important rule
    expect(highlightBtn.getAttribute('data-hl-active')).toBe('true');
    expect(highlightBtn.style.backgroundColor).toBe('var(--hl-amber-bg)');
    expect(highlightBtn.style.color).toBe('var(--text-primary)');
    expect(
      highlightBtn.matches('.vn-edit-toolbar-btn[data-active="true"]:not([data-hl-active="true"])'),
    ).toBe(false);
    expect(
      boldBtn.matches('.vn-edit-toolbar-btn[data-active="true"]:not([data-hl-active="true"])'),
    ).toBe(true);
    const editorCss = fs.readFileSync(EDITOR_CSS_PATH, 'utf8');
    expect(editorCss).toContain('.vn-edit-toolbar-btn[data-active="true"]:not([data-hl-active="true"])');

    // Choose blue color from highlight color picker popover
    const colorTrigger = barHost.querySelector(
      'button[aria-label="Highlight color"]',
    ) as HTMLButtonElement;
    expect(colorTrigger).not.toBeNull();
    act(() => {
      colorTrigger.click();
    });
    const blueSwatch = document.body.querySelector(
      'button[aria-label="Blue highlight"]',
    ) as HTMLButtonElement;
    expect(blueSwatch).not.toBeNull();
    act(() => {
      blueSwatch.click();
    });
    expect(editor.isActive('highlight', { color: 'blue' })).toBe(true);
    expect(editorHost.querySelector('mark.vn-hl[data-hl-color="blue"]')?.textContent).toBe(
      'Important',
    );
    expect(highlightBtn.getAttribute('data-hl-active')).toBe('true');
    expect(highlightBtn.style.backgroundColor).toBe('var(--hl-blue-bg)');
    expect(highlightBtn.style.color).toBe('var(--text-primary)');

    // Popover stays open after switching colors so users can compare highlights freely
    expect(document.body.querySelector('[role="dialog"][aria-label="Highlight colors"]')).not.toBeNull();
    const removeBtn = document.body.querySelector(
      'button[aria-label="Remove highlight"]',
    ) as HTMLButtonElement;
    expect(removeBtn).not.toBeNull();
    act(() => {
      removeBtn.click();
    });
    expect(editor.isActive('highlight')).toBe(false);
    expect(highlightBtn.getAttribute('data-hl-active')).toBeNull();

    act(() => {
      barRoot.unmount();
    });
    barHost.remove();
    editor.destroy();
    editorHost.remove();
  });

  it('multi-block formatting via EditFormattingBar locks and persists edits for every touched block', async () => {
    vi.useFakeTimers();
    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      const onEditBlock = vi.fn();
      const onLockBlock = vi.fn();
      const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

      const blocks: NoteBlock[] = [
        makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'First block text' }),
        makeBlock({ id: 'b2', sortKey: 'a1', contentMd: 'Second block text' }),
      ];

      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_multi"
            revision={1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={null}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onLockBlock={onLockBlock}
          />,
        );
        await Promise.resolve();
      });

      const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
      expect(capturedEditor).toBeDefined();

      // Select spanning from inside b1 into b2
      const b1Node = capturedEditor!.state.doc.child(0);
      const b2Start = b1Node.nodeSize;
      const spanFrom = 2;
      const spanTo = b2Start + 7;

      const highlightBtn = container.querySelector(
        '.vn-edit-toolbar button[aria-label="Highlight"]',
      ) as HTMLButtonElement;
      const boldBtn = container.querySelector(
        '.vn-edit-toolbar button[aria-label="Bold"]',
      ) as HTMLButtonElement;
      expect(highlightBtn).not.toBeNull();
      expect(boldBtn).not.toBeNull();

      await act(async () => {
        capturedEditor!.commands.setTextSelection({ from: spanFrom, to: spanTo });
        highlightBtn.click();
        vi.advanceTimersByTime(350);
      });

      expect(onLockBlock).toHaveBeenCalledWith('lec_multi', 'b1');
      expect(onLockBlock).toHaveBeenCalledWith('lec_multi', 'b2');
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({
          lectureId: 'lec_multi',
          blockId: 'b1',
          contentMd: expect.stringContaining('=='),
        }),
      );
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({
          lectureId: 'lec_multi',
          blockId: 'b2',
          contentMd: expect.stringContaining('=='),
        }),
      );

      onLockBlock.mockClear();
      onEditBlock.mockClear();

      await act(async () => {
        capturedEditor!.commands.setTextSelection({ from: spanFrom, to: spanTo });
        boldBtn.click();
        vi.advanceTimersByTime(350);
      });

      expect(onLockBlock).toHaveBeenCalledWith('lec_multi', 'b1');
      expect(onLockBlock).toHaveBeenCalledWith('lec_multi', 'b2');
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({
          lectureId: 'lec_multi',
          blockId: 'b1',
          contentMd: expect.stringContaining('**'),
        }),
      );
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({
          lectureId: 'lec_multi',
          blockId: 'b2',
          contentMd: expect.stringContaining('**'),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('exportPcLectureMarkdown normalizes colored highlights to standard ==term== while preserving other formatting and code/math blocks', async () => {
    let copiedText = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedText = text;
        }),
      },
    });

    const lecture: Lecture = {
      id: 'lec_1',
      courseId: 'crs_1',
      title: 'Algorithms 101',
      startedAt: 1000,
      endedAt: 61_000,
      durationMs: 60_000,
      audioPath: '',
      status: 'COMPLETED',
    };

    const blocks: NoteBlock[] = [
      makeBlock({
        id: 'b1',
        type: 'paragraph',
        contentMd:
          'Key ==[blue]term==, [==[blue]Docs==](https://example.com/?t=YWJj==), ==[blue](https://example.com)==, and ==plain== with **bold**, ~~strike~~, <u>u</u>.',
      }),
      makeBlock({
        id: 'b2',
        type: 'callout',
        calloutKind: 'warning',
        contentMd:
          'Watch ==[rose]edge case==, ==[rose](important)==, ==[blue](n log n)==, and ==[green]O(n)==.',
      }),
      makeBlock({
        id: 'b3',
        type: 'code',
        codeLang: 'python',
        contentMd: 's = "==[blue]keep_literal=="',
      }),
      makeBlock({
        id: 'b4',
        type: 'math',
        contentMd: 'x == [blue]y == z',
      }),
    ];

    const res = await exportPcLectureMarkdown(lecture, blocks, 'clipboard');
    expect(res.ok).toBe(true);
    expect(copiedText).toContain(
      'Key ==term==, [==Docs==](https://example.com/?t=YWJj==), ==[blue](https://example.com)==, and ==plain== with **bold**, ~~strike~~, <u>u</u>.',
    );
    expect(copiedText).toContain(
      'Watch ==edge case==, ==(important)==, ==(n log n)==, and ==O(n)==.',
    );
    expect(copiedText).not.toContain('==[blue]term==');
    expect(copiedText).not.toContain('==[rose]edge case==');
    expect(copiedText).not.toContain('==[rose](important)==');
    expect(copiedText).not.toContain('==[blue](n log n)==');
    expect(copiedText).not.toContain('==[green]O(n)==');
    // Code block content stays untouched
    expect(copiedText).toContain('s = "==[blue]keep_literal=="');
    // Math block content stays untouched
    expect(copiedText).toContain('x == [blue]y == z');
  });

  it('RichInlineText renders multi-line hardBreaks as <br> elements alongside rich marks', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <RichInlineText className="multi-inline" text={'Line one\n**Line two**\n\\(x^2\\)'} />,
      );
    });

    const wrapper = container.querySelector('.multi-inline');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.querySelectorAll('br')).toHaveLength(2);
    expect(wrapper?.querySelector('strong')?.textContent).toBe('Line two');
    expect(wrapper?.querySelector('.katex')).not.toBeNull();
  });

  it('EditFormattingBar enforces depth-1 outdent disabled, depth-2 outdent enabled, and depth-6 indent disabled without orphaning blockId', () => {
    const editorHost = document.createElement('div');
    document.body.appendChild(editorHost);
    const editor = createLivingEditor({
      element: editorHost,
      blocks: [
        makeBlock({
          id: 'b_list_indent',
          sortKey: 'a0',
          type: 'bullet',
          contentMd: '- Item 1\n- Item 2',
        }),
        makeBlock({
          id: 'b_depth6',
          sortKey: 'a1',
          type: 'bullet',
          contentMd: [
            '- L1',
            '  - L2',
            '    - L3',
            '      - L4',
            '        - L5',
            '          - L6a',
            '          - L6b',
          ].join('\n'),
        }),
      ],
      editable: true,
      onSeekAudio: vi.fn(),
    });

    const barHost = document.createElement('div');
    document.body.appendChild(barHost);
    const barRoot = createRoot(barHost);
    act(() => {
      barRoot.render(<EditFormattingBar editor={editor} />);
    });

    const getIndentBtn = () =>
      barHost.querySelector('button[aria-label="Increase indent"]') as HTMLButtonElement;
    const getOutdentBtn = () =>
      barHost.querySelector('button[aria-label="Decrease indent"]') as HTMLButtonElement;

    const findTextPos = (needle: string): number => {
      let found = -1;
      editor.state.doc.descendants((node, pos) => {
        if (found !== -1) return false;
        if (node.isText && node.text?.includes(needle)) {
          found = pos + 1;
          return false;
        }
        return true;
      });
      return found;
    };

    // Depth-1 first item: both indent & outdent disabled
    act(() => {
      editor.commands.setTextSelection(findTextPos('Item 1'));
    });
    expect(countListItemAncestors(editor)).toBe(1);
    expect(getIndentBtn().disabled).toBe(true);
    expect(getOutdentBtn().disabled).toBe(true);

    // Depth-1 second item: indent enabled, outdent strictly disabled (never orphans top-level list!)
    act(() => {
      editor.commands.setTextSelection(findTextPos('Item 2'));
    });
    expect(countListItemAncestors(editor)).toBe(1);
    expect(getIndentBtn().disabled).toBe(false);
    expect(getOutdentBtn().disabled).toBe(true);

    // Click Increase indent -> sinks to depth 2, outdent becomes enabled
    act(() => {
      getIndentBtn().click();
    });
    expect(countListItemAncestors(editor)).toBe(2);
    expect(getOutdentBtn().disabled).toBe(false);
    expect(extractBlockContentMd(editor.state.doc.child(0)).contentMd).toBe(
      '- Item 1\n  - Item 2',
    );
    expect(editor.state.doc.child(0).attrs.blockId).toBe('b_list_indent');

    // Click Decrease indent -> lifts back to depth 1, outdent disabled again, zero orphan blocks
    act(() => {
      getOutdentBtn().click();
    });
    expect(countListItemAncestors(editor)).toBe(1);
    expect(getOutdentBtn().disabled).toBe(true);
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).attrs.blockId).toBe('b_list_indent');

    // Depth-6 second sibling item: indent strictly disabled (MAX_LIST_NESTING_DEPTH=6), outdent enabled
    act(() => {
      editor.commands.setTextSelection(findTextPos('L6b'));
    });
    expect(countListItemAncestors(editor)).toBe(6);
    expect(getIndentBtn().disabled).toBe(true);
    expect(getOutdentBtn().disabled).toBe(false);

    // Verify nested list marker rules & zero CSS gradients in editor.css
    const editorCss = fs.readFileSync(EDITOR_CSS_PATH, 'utf8');
    expect(editorCss).toContain('list-style-type: circle');
    expect(editorCss).toContain('list-style-type: square');
    expect(editorCss).toContain('list-style-type: lower-alpha');
    expect(editorCss).toContain('list-style-type: lower-roman');
    expect(editorCss).not.toMatch(/gradient\(/i);

    act(() => {
      barRoot.unmount();
    });
    barHost.remove();
    editor.destroy();
    editorHost.remove();
  });

  it('supports circular swatches with same-color selection ring, custom Tooltip, and ColorPicker custom hex/alpha highlights round-trip', async () => {
    const editorHost = document.createElement('div');
    document.body.appendChild(editorHost);
    const editor = createLivingEditor({
      element: editorHost,
      blocks: [makeBlock({ id: 'b_custom_hl', contentMd: 'Select custom color text' })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    editor.commands.setTextSelection({ from: 1, to: 14 });

    const barHost = document.createElement('div');
    document.body.appendChild(barHost);
    const barRoot = createRoot(barHost);
    act(() => {
      barRoot.render(<EditFormattingBar editor={editor} />);
    });

    // Zero native HTML title tooltips on formatting toolbar
    expect(barHost.querySelector('[title]')).toBeNull();

    // Open highlight popover
    const colorTrigger = barHost.querySelector(
      'button[aria-label="Highlight color"]',
    ) as HTMLButtonElement;
    act(() => {
      colorTrigger.click();
    });

    // Select Green -> popover stays open and ring matches green (NOT var(--accent-text))
    const greenSwatchBtn = document.body.querySelector(
      'button[aria-label="Green highlight"]',
    ) as HTMLButtonElement;
    expect(greenSwatchBtn).not.toBeNull();
    expect(greenSwatchBtn.getAttribute('title')).toBeNull();
    act(() => {
      greenSwatchBtn.click();
    });
    expect(document.body.querySelector('[role="dialog"][aria-label="Highlight colors"]')).not.toBeNull();
    const activeGreenDot = document.body.querySelector(
      'button[aria-label="Green highlight"] .vn-hl-swatch',
    ) as HTMLElement;
    expect(activeGreenDot.style.boxShadow).toContain('var(--hl-green-border)');
    expect(activeGreenDot.style.boxShadow).not.toContain('var(--accent-text)');

    // Solid filled rainbow swatch (no hollow inner cutout)
    const customDot = document.body.querySelector(
      'button[aria-label="Custom highlight color"] .kl-swatch-rainbow',
    ) as HTMLElement;
    expect(customDot).not.toBeNull();
    expect(customDot.childElementCount).toBe(0);

    // Switching to another preset color keeps popover open
    const roseSwatchBtn = document.body.querySelector(
      'button[aria-label="Rose highlight"]',
    ) as HTMLButtonElement;
    act(() => {
      roseSwatchBtn.click();
    });
    expect(document.body.querySelector('[role="dialog"][aria-label="Highlight colors"]')).not.toBeNull();
    expect(editor.isActive('highlight', { color: 'rose' })).toBe(true);

    // Open nested Color Picker via 6th rainbow swatch and apply #14B8A6
    const customBtn = document.body.querySelector(
      'button[aria-label="Custom highlight color"]',
    ) as HTMLButtonElement;
    expect(customBtn).not.toBeNull();
    act(() => {
      customBtn.click();
    });

    const colorPickerDialog = document.body.querySelector(
      '[role="dialog"][aria-label="Color Picker"]',
    ) as HTMLElement;
    expect(colorPickerDialog).not.toBeNull();
    const hexInput = colorPickerDialog.querySelector(
      'input[aria-label="Hex color"]',
    ) as HTMLInputElement;
    act(() => {
      hexInput.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(hexInput, '#14B8A6');
      hexInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // Typing in Hex color input must NOT lose focus to editor
    expect(document.activeElement).toBe(hexInput);

    const customMark = editorHost.querySelector(
      'mark.vn-hl[data-hl-color="#14b8a6"]',
    ) as HTMLElement;
    expect(customMark).not.toBeNull();
    expect(customMark.style.backgroundColor).toContain('rgba(20, 184, 166');
    expect(customMark.style.borderBottomColor).toBe('');

    // Round-trip serialization and parsing for custom hex & alpha highlights
    const serialized = extractBlockContentMd(editor.state.doc.firstChild!).contentMd;
    expect(serialized).toContain('==[#14b8a6]Select custom==');
    const reparsed = parseInlineMarkdown('Before ==[#5823cd80]translucent== after');
    expect(reparsed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: 'translucent',
          marks: [{ type: 'highlight', attrs: { color: '#5823cd80' } }],
        }),
      ]),
    );

    // Markdown export strips custom hex prefix cleanly
    let exported = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          exported = text;
        }),
      },
    });
    const res = await exportPcLectureMarkdown(
      {
        id: 'lec_custom_hl',
        courseId: 'c1',
        title: 'Custom Highlight',
        startedAt: 1000,
        endedAt: 2000,
        durationMs: 1000,
        audioPath: '',
        status: 'COMPLETED',
      },
      [makeBlock({ id: 'b1', contentMd: 'Note ==[#5823cd]vivid== and ==[#5823cd80]soft==.' })],
      'clipboard',
    );
    expect(res.ok).toBe(true);
    expect(exported).toContain('Note ==vivid== and ==soft==.');

    act(() => {
      barRoot.unmount();
    });
    barHost.remove();
    editor.destroy();
    editorHost.remove();
  });

  it('LivingEditor auto-renumbers sibling numbered block on edit or retract without false-locking untouched siblings', async () => {
    vi.useFakeTimers();
    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      const onEditBlock = vi.fn();
      const onLockBlock = vi.fn();
      const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

      const n1 = makeBlock({
        id: 'n1',
        sortKey: 'a0',
        type: 'numbered',
        contentMd: '1. Step A\n2. Step B',
      });
      const n2 = makeBlock({
        id: 'n2',
        sortKey: 'a1',
        type: 'numbered',
        contentMd: '1. Step C',
      });

      const renderWith = async (
        blocks: NoteBlock[],
        pendingPatch: ApplyPatchOpsPayload | null,
        mode: 'edit' | 'live',
      ) => {
        await act(async () => {
          root!.render(
            <LivingEditor
              lectureId="lec_num"
              revision={pendingPatch?.revision ?? 1}
              hydrateGeneration={1}
              blocks={blocks}
              pendingPatch={pendingPatch}
              mode={mode}
              theme="light"
              activePlaybackMs={null}
              highlightedBlockId={null}
              onSeekAudio={vi.fn()}
              onEditBlock={onEditBlock}
              onLockBlock={onLockBlock}
              onPatchConsumed={() => {
                void renderWith(blocks, null, mode);
              }}
            />,
          );
          await Promise.resolve();
        });
      };

      await renderWith([n1, n2], null, 'edit');
      const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
      expect(capturedEditor).toBeDefined();

      const getOl = (id: string) =>
        container!.querySelector(`[data-block-id="${id}"] ol`) as HTMLOListElement | null;
      expect(getOl('n1')?.start).toBe(1);
      expect(getOl('n2')?.start).toBe(3);

      // Indent "Step B" inside n1 -> n1 top-level item count drops from 2 to 1, n2 auto-renumbers to 2
      let stepBPos = -1;
      capturedEditor!.state.doc.descendants((node, pos) => {
        if (stepBPos !== -1) return false;
        if (node.isText && node.text?.includes('Step B')) {
          stepBPos = pos + 1;
          return false;
        }
        return true;
      });
      expect(stepBPos).toBeGreaterThan(0);

      await act(async () => {
        capturedEditor!.commands.setTextSelection(stepBPos);
        capturedEditor!.chain().focus().sinkListItem('listItem').run();
        vi.advanceTimersByTime(350);
      });

      expect(getOl('n2')?.start).toBe(2);
      expect(getOl('n2')?.getAttribute('start')).toBe('2');
      // Untouched sibling n2 must NOT be locked or reported as edited, and explicitStart stays null!
      expect(container.querySelector('[data-block-id="n2"]')?.getAttribute('data-block-status')).toBe('stable');
      expect(capturedEditor!.state.doc.child(1).attrs.explicitStart).toBeNull();
      expect(onLockBlock).toHaveBeenCalledWith('lec_num', 'n1');
      expect(onLockBlock).not.toHaveBeenCalledWith('lec_num', 'n2');
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({ blockId: 'n1', contentMd: '1. Step A\n  1. Step B' }),
      );
      expect(onEditBlock).not.toHaveBeenCalledWith(expect.objectContaining({ blockId: 'n2' }));

      // Now switch to a fresh pair in live mode and retract n1 via ApplyPatchOps -> n2 renumbers to start=1 without locking or mutating explicitStart
      onLockBlock.mockClear();
      onEditBlock.mockClear();
      Element.prototype.animate = vi.fn(() => {
        const finished = Promise.resolve() as unknown as Promise<Animation>;
        return { cancel: vi.fn(), finish: vi.fn(), finished } as unknown as Animation;
      });
      vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
        { top: 10, left: 10, width: 100, height: 16, right: 110, bottom: 26 } as DOMRect,
      ] as unknown as DOMRectList);

      const n1Live = makeBlock({
        id: 'n1_live',
        sortKey: 'b0',
        type: 'numbered',
        contentMd: '1. Live A\n2. Live B',
      });
      const n2Live = makeBlock({
        id: 'n2_live',
        sortKey: 'b1',
        type: 'numbered',
        contentMd: '1. Live C',
      });

      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_num_retract"
            revision={1}
            hydrateGeneration={1}
            blocks={[n1Live, n2Live]}
            pendingPatch={null}
            mode="live"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onLockBlock={onLockBlock}
          />,
        );
        await Promise.resolve();
      });

      expect(getOl('n2_live')?.start).toBe(3);

      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_num_retract"
            revision={2}
            hydrateGeneration={1}
            blocks={[n2Live]}
            pendingPatch={{
              lectureId: 'lec_num_retract',
              revision: 2,
              mutations: [{ type: 'retract', blockId: 'n1_live', reason: 'Removed' }],
            }}
            mode="live"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onLockBlock={onLockBlock}
          />,
        );
        await Promise.resolve();
      });

      await act(async () => {
        vi.advanceTimersByTime(1100);
      });

      expect(container.querySelector('[data-block-id="n1_live"]')).toBeNull();
      expect(getOl('n2_live')?.start).toBe(1);
      expect(getOl('n2_live')?.getAttribute('start')).toBeNull();
      expect(container.querySelector('[data-block-id="n2_live"]')?.getAttribute('data-block-status')).toBe('stable');
      expect(onLockBlock).not.toHaveBeenCalled();
      expect(onEditBlock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('LivingEditor prepends afterBlockId:null insert when sortKey < firstSortKey and appends when sortKey > firstSortKey', async () => {
    vi.useFakeTimers();
    try {
      Element.prototype.animate = vi.fn(() => {
        const finished = Promise.resolve() as unknown as Promise<Animation>;
        return {
          cancel: vi.fn(),
          finish: vi.fn(),
          finished,
        } as unknown as Animation;
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Existing first' });
      const b2 = makeBlock({ id: 'b2', sortKey: 'a1', contentMd: 'Existing second' });
      const h0 = makeBlock({ id: 'h0', sortKey: 'Z', type: 'h1', contentMd: 'Prepended Heading', revision: 2 });
      const tailNull = makeBlock({ id: 'tail_null', sortKey: 'a3', contentMd: 'Appended tail', revision: 3 });

      const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
        await act(async () => {
          root!.render(
            <LivingEditor
              lectureId="lec_prepend"
              revision={pendingPatch?.revision ?? 1}
              hydrateGeneration={1}
              blocks={blocks}
              pendingPatch={pendingPatch}
              mode="live"
              theme="light"
              activePlaybackMs={null}
              highlightedBlockId={null}
              onSeekAudio={vi.fn()}
              onPatchConsumed={() => {
                void renderWith(blocks, null);
              }}
            />,
          );
          await Promise.resolve();
        });
      };

      await renderWith([b1, b2], null);

      // sortKey 'Z' < 'a0' -> prepends at index 0
      await renderWith([h0, b1, b2], {
        lectureId: 'lec_prepend',
        revision: 2,
        mutations: [{ type: 'insert', afterBlockId: null, block: h0 }],
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(
        Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual(['h0', 'b1', 'b2']);

      // sortKey 'a3' > 'Z' -> appends at tail (preserving tailNull behavior)
      await renderWith([h0, b1, b2, tailNull], {
        lectureId: 'lec_prepend',
        revision: 3,
        mutations: [{ type: 'insert', afterBlockId: null, block: tailNull }],
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(
        Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual(['h0', 'b1', 'b2', 'tail_null']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('EditFormattingBar converts top-level blocks across H2, H3, Bullet, Numbered, and Paragraph with zero orphans and proper guards', async () => {
    vi.useFakeTimers();
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      const onEditBlock = vi.fn();
      const blocks: NoteBlock[] = [
        makeBlock({ id: 'p1', sortKey: 'a0', type: 'paragraph', contentMd: 'Use **binary** search' }),
        makeBlock({ id: 'n2', sortKey: 'a1', type: 'numbered', contentMd: '1. Second step' }),
        makeBlock({
          id: 'list1',
          sortKey: 'a2',
          type: 'bullet',
          contentMd: '- Parent\n  - Child\n- Sibling',
        }),
        makeBlock({ id: 'h_empty', sortKey: 'a3', type: 'h2', contentMd: '' }),
      ];

      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_block_switch"
            revision={1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={null}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
          />,
        );
        await Promise.resolve();
      });

      const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
      expect(capturedEditor).toBeDefined();
      const ed = capturedEditor!;

      const getBtn = (label: string) =>
        container!.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

      expect(getBtn('Heading 2')).not.toBeNull();
      expect(getBtn('Heading 3')).not.toBeNull();
      expect(getBtn('Bullet list')).not.toBeNull();
      expect(getBtn('Numbered list')).not.toBeNull();

      const blockStartPos = (blockId: string): number => {
        let offset = 0;
        for (let i = 0; i < ed.state.doc.childCount; i += 1) {
          const child = ed.state.doc.child(i);
          if (child.attrs.blockId === blockId) return offset;
          offset += child.nodeSize;
        }
        throw new Error(`Block not found: ${blockId}`);
      };

      // Place cursor inside p1
      await act(async () => {
        ed.commands.setTextSelection(blockStartPos('p1') + 2);
      });

      // 1. Paragraph -> H2 -> H3 -> Paragraph toggle
      await act(async () => {
        getBtn('Heading 2')!.click();
        vi.advanceTimersByTime(320);
      });
      expect(container!.querySelector('[data-block-id="p1"] .vn-block-content h2')).not.toBeNull();
      expect(container!.querySelectorAll('[data-block-id="p1"]').length).toBe(1);
      expect(getBtn('Heading 2')!.getAttribute('aria-pressed')).toBe('true');
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({
          blockId: 'p1',
          type: 'h2',
          contentMd: 'Use **binary** search',
        }),
      );

      onEditBlock.mockClear();
      await act(async () => {
        getBtn('Heading 3')!.click();
        vi.advanceTimersByTime(320);
      });
      expect(container!.querySelector('[data-block-id="p1"] .vn-block-content h3')).not.toBeNull();
      expect(getBtn('Heading 3')!.getAttribute('aria-pressed')).toBe('true');
      expect(getBtn('Heading 2')!.getAttribute('aria-pressed')).toBe('false');
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({ blockId: 'p1', type: 'h3', contentMd: 'Use **binary** search' }),
      );

      onEditBlock.mockClear();
      await act(async () => {
        getBtn('Heading 3')!.click();
        vi.advanceTimersByTime(320);
      });
      expect(container!.querySelector('[data-block-id="p1"] .vn-block-content p')).not.toBeNull();
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({ blockId: 'p1', type: 'paragraph' }),
      );

      // 2. Paragraph -> Bullet -> Numbered (zero duplicate blockId, n2 auto-renumbers to start=2 without false-locking)
      onEditBlock.mockClear();
      await act(async () => {
        getBtn('Bullet list')!.click();
        vi.advanceTimersByTime(320);
      });
      expect(container!.querySelector('[data-block-id="p1"] .vn-block-content ul')).not.toBeNull();
      expect(container!.querySelectorAll('[data-block-id="p1"]').length).toBe(1);
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({ blockId: 'p1', type: 'bullet', contentMd: '- Use **binary** search' }),
      );

      onEditBlock.mockClear();
      await act(async () => {
        getBtn('Numbered list')!.click();
        vi.advanceTimersByTime(320);
      });
      expect(container!.querySelector('[data-block-id="p1"] .vn-block-content ol')).not.toBeNull();
      expect(container!.querySelectorAll('[data-block-id="p1"]').length).toBe(1);
      expect(
        (container!.querySelector('[data-block-id="n2"] .vn-block-content > ol') as HTMLOListElement | null)
          ?.start,
      ).toBe(2);
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({ blockId: 'p1', type: 'numbered', contentMd: '1. Use **binary** search' }),
      );
      expect(onEditBlock).not.toHaveBeenCalledWith(expect.objectContaining({ blockId: 'n2' }));

      // 3. Multi-item nested bullet -> Numbered keeps all items & nested child with zero orphans
      let siblingPos = -1;
      ed.state.doc.descendants((node, pos) => {
        if (siblingPos < 0 && node.isText && node.text?.includes('Sibling')) {
          siblingPos = pos + 1;
        }
      });
      expect(siblingPos).toBeGreaterThan(0);
      await act(async () => {
        // Avoid happy-dom synchronous selectionchange recursion inside prosemirror-view Selection.collapse
        ed.view.dom.blur();
        ed.commands.setTextSelection(siblingPos);
      });

      onEditBlock.mockClear();
      await act(async () => {
        getBtn('Numbered list')!.click();
        vi.advanceTimersByTime(320);
      });
      expect(container!.querySelectorAll('[data-block-id]').length).toBe(4);
      expect(container!.querySelector('[data-block-id="list1"] .vn-block-content > ol')).not.toBeNull();
      expect(container!.querySelector('[data-block-id="list1"] .vn-block-content > ol ul')).not.toBeNull();
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({
          blockId: 'list1',
          type: 'numbered',
          contentMd: '1. Parent\n  - Child\n2. Sibling',
        }),
      );

      // Converting multi-item list to H2 keeps single block with all text (no orphan split)
      onEditBlock.mockClear();
      await act(async () => {
        getBtn('Heading 2')!.click();
        vi.advanceTimersByTime(320);
      });
      expect(container!.querySelectorAll('[data-block-id]').length).toBe(4);
      expect(container!.querySelector('[data-block-id="list1"] .vn-block-content h2')?.textContent).toBe(
        'Parent Child Sibling',
      );
      expect(onEditBlock).toHaveBeenCalledWith(
        expect.objectContaining({
          blockId: 'list1',
          type: 'h2',
          contentMd: 'Parent Child Sibling',
        }),
      );

      // 4. Empty heading -> toggle off to empty paragraph preserves blockId
      await act(async () => {
        ed.view.dom.blur();
        ed.commands.setTextSelection(blockStartPos('h_empty') + 1);
      });
      await act(async () => {
        getBtn('Heading 2')!.click();
        vi.advanceTimersByTime(320);
      });
      expect(container!.querySelector('[data-block-id="h_empty"] .vn-block-content p')).not.toBeNull();

      // 5. Multi-block selection (p1..n2) disables all 4 buttons
      await act(async () => {
        ed.view.dom.blur();
        ed.commands.setTextSelection({
          from: blockStartPos('p1') + 3,
          to: blockStartPos('n2') + 4,
        });
      });
      expect(getBtn('Heading 2')!.disabled).toBe(true);
      expect(getBtn('Heading 3')!.disabled).toBe(true);
      expect(getBtn('Bullet list')!.disabled).toBe(true);
      expect(getBtn('Numbered list')!.disabled).toBe(true);
    } finally {
      setEditableSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('convertTopLevelBlockType preserves multi-item lines as hardBreaks, supports atomic undo, and disables on callout/code/multi-block', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const editor = createLivingEditor({
      element: host,
      editable: true,
      blocks: [
        makeBlock({
          id: 'nested_undo',
          sortKey: 'a0',
          type: 'bullet',
          contentMd: '- **Key** point\n  - Sub detail\n- Next item',
        }),
        makeBlock({
          id: 'c1',
          sortKey: 'a1',
          type: 'callout',
          calloutKind: 'warning',
          contentMd: 'Watch edge case',
        }),
        makeBlock({
          id: 'code1',
          sortKey: 'a2',
          type: 'code',
          codeLang: 'ts',
          contentMd: 'const x = 1;',
        }),
      ],
      onSeekAudio: vi.fn(),
    });

    try {
      await act(async () => {
        root!.render(<EditFormattingBar editor={editor} />);
        await Promise.resolve();
      });

      const getBtn = (label: string) =>
        container!.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

      // Place cursor inside the first list item
      await act(async () => {
        editor.commands.setTextSelection(4);
      });
      expect(getBtn('Bullet list')!.disabled).toBe(false);
      expect(getBtn('Bullet list')!.getAttribute('aria-pressed')).toBe('true');

      let converted = false;
      await act(async () => {
        converted = convertTopLevelBlockType(editor, 'bullet');
      });
      expect(converted).toBe(true);
      expect(editor.state.doc.childCount).toBe(3);
      const asPara = editor.state.doc.child(0);
      expect(asPara.type.name).toBe('paragraph');
      expect(asPara.attrs.blockId).toBe('nested_undo');
      expect(extractBlockContentMd(asPara)).toEqual({
        type: 'paragraph',
        contentMd: '**Key** point\nSub detail\nNext item',
        codeLang: null,
      });

      // Single undo restores the full nested bullet list atomically
      let undone = false;
      await act(async () => {
        undone = editor.commands.undo();
      });
      expect(undone).toBe(true);
      expect(editor.state.doc.childCount).toBe(3);
      const restored = editor.state.doc.child(0);
      expect(restored.type.name).toBe('bulletList');
      expect(restored.attrs.blockId).toBe('nested_undo');
      expect(extractBlockContentMd(restored)).toEqual({
        type: 'bullet',
        contentMd: '- **Key** point\n  - Sub detail\n- Next item',
        codeLang: null,
      });

      // Cursor inside callout -> all 4 buttons disabled and convert returns false
      const calloutPos = editor.state.doc.child(0).nodeSize + 2;
      await act(async () => {
        editor.commands.setTextSelection(calloutPos);
      });
      expect(getBtn('Heading 2')!.disabled).toBe(true);
      expect(getBtn('Heading 3')!.disabled).toBe(true);
      expect(getBtn('Bullet list')!.disabled).toBe(true);
      expect(getBtn('Numbered list')!.disabled).toBe(true);
      expect(convertTopLevelBlockType(editor, 'h2')).toBe(false);

      // NodeSelection on codeBlock atom -> all 4 buttons disabled and convert returns false
      const codePos = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize;
      await act(async () => {
        editor.commands.setNodeSelection(codePos);
      });
      expect(getBtn('Heading 2')!.disabled).toBe(true);
      expect(getBtn('Bullet list')!.disabled).toBe(true);
      expect(convertTopLevelBlockType(editor, 'bullet')).toBe(false);

      // Selection spanning two blocks -> convert returns false and buttons disabled
      await act(async () => {
        editor.commands.setTextSelection({ from: 4, to: calloutPos });
      });
      expect(getBtn('Heading 2')!.disabled).toBe(true);
      expect(convertTopLevelBlockType(editor, 'numbered')).toBe(false);
    } finally {
      editor.destroy();
      host.remove();
    }
  });

  const mountListIndentFixture = (id: string, lines: string[]) => {
    const editorHost = document.createElement('div');
    document.body.appendChild(editorHost);
    const editor = createLivingEditor({
      element: editorHost,
      blocks: [makeBlock({ id, type: 'bullet', contentMd: lines.join('\n') })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    const barHost = document.createElement('div');
    document.body.appendChild(barHost);
    const barRoot = createRoot(barHost);
    act(() => {
      barRoot.render(<EditFormattingBar editor={editor} />);
    });
    const findTextPos = (needle: string): number => {
      let found = -1;
      editor.state.doc.descendants((node, pos) => {
        if (found !== -1) return false;
        if (node.isText && node.text?.includes(needle)) {
          found = pos + 1;
          return false;
        }
        return true;
      });
      return found;
    };
    const selectRange = (startNeedle: string, endNeedle: string) => {
      const from = findTextPos(startNeedle);
      const to = findTextPos(endNeedle);
      expect(from).toBeGreaterThan(0);
      expect(to).toBeGreaterThan(from);
      act(() => {
        editor.commands.setTextSelection({ from, to });
      });
    };
    const button = (label: string) =>
      barHost.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
    const cleanup = () => {
      act(() => {
        barRoot.unmount();
      });
      barHost.remove();
      editor.destroy();
      editorHost.remove();
    };
    return { editor, findTextPos, selectRange, button, cleanup };
  };

  it('DR-08: EditFormattingBar disables Increase indent when multi-item selection spans an intermediate depth-6 nested subtree', () => {
    const fixture = mountListIndentFixture('b_multi_depth', [
      '- Anchor Top',
      '- Start Shallow',
      '- Middle Deep',
      '  - D2',
      '    - D3',
      '      - D4',
      '        - D5',
      '          - D6',
      '- End Shallow',
    ]);
    try {
      fixture.selectRange('Start Shallow', 'End Shallow');
      // Endpoints are depth 1, but intermediate item "Middle Deep" reaches depth 6 -> sinking would hit depth 7
      expect(fixture.button('Increase indent').disabled).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  it('DR-06: blockTypeConvert guards read-only/destroyed editors, blocks lossy list-to-text on non-paragraph listItem children, and round-trips bullet -> paragraph -> bullet losslessly', async () => {
    // 1. Read-only editor (Live mode) must reject conversion and report canConvert: false
    const roHost = document.createElement('div');
    document.body.appendChild(roHost);
    const roEditor = createLivingEditor({
      element: roHost,
      editable: false,
      blocks: [makeBlock({ id: 'ro_1', sortKey: 'a0', type: 'paragraph', contentMd: 'Read only text' })],
      onSeekAudio: vi.fn(),
    });
    try {
      roEditor.commands.setTextSelection(2);
      expect(getTopLevelBlockConversionState(roEditor)).toEqual({
        canConvert: false,
        canConvertToText: false,
        activeType: null,
      });
      expect(convertTopLevelBlockType(roEditor, 'h2')).toBe(false);
      expect(roEditor.state.doc.child(0).type.name).toBe('paragraph');
      expect(roEditor.state.doc.child(0).attrs.status).toBe('stable');
    } finally {
      roEditor.destroy();
      roHost.remove();
    }

    // 2. Destroyed editor returns false safely
    expect(getTopLevelBlockConversionState(roEditor).canConvert).toBe(false);
    expect(convertTopLevelBlockType(roEditor, 'h2')).toBe(false);

    // 3. Round-trip bullet -> paragraph -> bullet preserves all 3 distinct items (no collapse)
    const rtHost = document.createElement('div');
    document.body.appendChild(rtHost);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const editor = createLivingEditor({
      element: rtHost,
      editable: true,
      blocks: [
        makeBlock({
          id: 'rt_list',
          sortKey: 'a0',
          type: 'bullet',
          contentMd: '- **Alpha**\n- Beta\n- Gamma',
        }),
      ],
      onSeekAudio: vi.fn(),
    });

    try {
      await act(async () => {
        root!.render(<EditFormattingBar editor={editor} />);
        await Promise.resolve();
      });

      const getBtn = (label: string) =>
        container!.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

      await act(async () => {
        editor.commands.setTextSelection(4);
      });
      // Toggle bullet -> paragraph (hardBreak-separated lines)
      await act(async () => {
        expect(convertTopLevelBlockType(editor, 'bullet')).toBe(true);
      });
      expect(editor.state.doc.child(0).type.name).toBe('paragraph');
      expect(extractBlockContentMd(editor.state.doc.child(0)).contentMd).toBe(
        '**Alpha**\nBeta\nGamma',
      );

      // Toggle paragraph -> bullet again: must split hardBreaks back into 3 distinct listItems!
      await act(async () => {
        expect(convertTopLevelBlockType(editor, 'bullet')).toBe(true);
      });
      expect(editor.state.doc.child(0).type.name).toBe('bulletList');
      expect(editor.state.doc.child(0).childCount).toBe(3);
      expect(extractBlockContentMd(editor.state.doc.child(0)).contentMd).toBe(
        '- **Alpha**\n- Beta\n- Gamma',
      );

      // 4. listItem containing a non-paragraph child (codeBlock) MUST block list-to-paragraph/heading
      //    while still allowing lossless bulletList <-> orderedList swap!
      const { schema } = editor.state;
      const listWithCode = schema.nodes.bulletList!.create(
        {
          blockId: 'rt_list',
          sortKey: 'a0',
          audioStartMs: 0,
          audioEndMs: 0,
          status: 'stable',
          revision: 1,
        },
        schema.nodes.listItem!.create(null, [
          schema.nodes.paragraph!.create(null, schema.text('Item with code')),
          schema.nodes.codeBlock!.create({ language: 'ts', code: 'const keepMe = 42;' }),
        ]),
      );
      await act(async () => {
        const tr = editor.state.tr.replaceWith(0, editor.state.doc.content.size, listWithCode);
        editor.view.dispatch(tr);
        editor.commands.setTextSelection(4);
      });

      const findNestedCode = (): string | null => {
        let found: string | null = null;
        editor.state.doc.descendants((node) => {
          if (node.type.name === 'codeBlock') {
            found = String(node.attrs.code ?? '');
            return false;
          }
          return true;
        });
        return found;
      };

      const stateWithCode = getTopLevelBlockConversionState(editor);
      expect(stateWithCode.canConvert).toBe(true);
      expect(stateWithCode.canConvertToText).toBe(false);
      expect(getBtn('Heading 2')!.disabled).toBe(true);
      expect(getBtn('Heading 3')!.disabled).toBe(true);
      expect(getBtn('Bullet list')!.disabled).toBe(true);
      expect(getBtn('Numbered list')!.disabled).toBe(false);

      // Lossy conversions to H2 or paragraph (toggle bullet off) MUST return false and preserve codeBlock
      expect(convertTopLevelBlockType(editor, 'h2')).toBe(false);
      expect(convertTopLevelBlockType(editor, 'bullet')).toBe(false);
      expect(editor.state.doc.child(0).type.name).toBe('bulletList');
      expect(findNestedCode()).toBe('const keepMe = 42;');

      // Lossless swap bulletList -> orderedList MUST succeed and preserve codeBlock!
      await act(async () => {
        expect(convertTopLevelBlockType(editor, 'numbered')).toBe(true);
      });
      expect(editor.state.doc.child(0).type.name).toBe('orderedList');
      expect(findNestedCode()).toBe('const keepMe = 42;');
    } finally {
      editor.destroy();
      rtHost.remove();
    }
  });

  it('DR2-02: EditFormattingBar keeps outdent and indent enabled for multi-item depth-2 sibling selection even when parent has an unselected depth-6 sibling', () => {
    const fixture = mountListIndentFixture('b_nested_siblings', [
      '- Parent',
      '  - Child A',
      '  - Child B',
      '  - Child C',
      '  - Unselected Deep',
      '    - D3',
      '      - D4',
      '        - D5',
      '          - D6',
    ]);
    try {
      fixture.selectRange('Child B', 'Child C');
      // Both Child B and Child C are at depth 2 with no depth-6 children; enclosing Parent must NOT disable outdent or indent!
      expect(fixture.button('Decrease indent').disabled).toBe(false);
      expect(fixture.button('Increase indent').disabled).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('DR3-05: Tab and Shift-Tab keyboard shortcuts enforce the same depth guards as EditFormattingBar', () => {
    const fixture = mountListIndentFixture('b_kbd_guard', [
      '- Top A',
      '- Top B',
      '  - Nested 2',
      '    - Nested 3',
      '      - Nested 4',
      '        - Nested 5',
      '          - Nested 6A',
      '          - Nested 6B',
    ]);
    const dispatchKey = (key: string, shiftKey = false) => {
      act(() => {
        fixture.editor.view.dom.dispatchEvent(
          new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }),
        );
      });
    };
    try {
      // 1. Shift-Tab at depth 1 of a multi-item list must NOT split out an orphan paragraph without blockId
      act(() => {
        fixture.editor.commands.setTextSelection(fixture.findTextPos('Top B'));
      });
      expect(countListItemAncestors(fixture.editor)).toBe(1);
      dispatchKey('Tab', true);
      expect(fixture.editor.state.doc.childCount).toBe(1);
      expect(fixture.editor.state.doc.child(0).attrs.blockId).toBe('b_kbd_guard');
      expect(countListItemAncestors(fixture.editor)).toBe(1);

      // 2. Tab at depth 6 (second sibling) must NOT sink past MAX_LIST_NESTING_DEPTH (6)
      act(() => {
        fixture.editor.commands.setTextSelection(fixture.findTextPos('Nested 6B'));
      });
      expect(countListItemAncestors(fixture.editor)).toBe(6);
      dispatchKey('Tab', false);
      expect(countListItemAncestors(fixture.editor)).toBe(6);

      // 3. Shift-Tab at depth 6 outdents to depth 5, and Tab back indents to depth 6
      dispatchKey('Tab', true);
      expect(countListItemAncestors(fixture.editor)).toBe(5);
      dispatchKey('Tab', false);
      expect(countListItemAncestors(fixture.editor)).toBe(6);
    } finally {
      fixture.cleanup();
    }
  });

  it('activates highlighter brush mode when clicking Highlight with empty selection and paints text on drag release', () => {
    const editorHost = document.createElement('div');
    document.body.appendChild(editorHost);
    const editor = createLivingEditor({
      element: editorHost,
      blocks: [makeBlock({ id: 'b_brush', contentMd: 'Drag across words to paint highlights' })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    // Collapsed cursor (no text selected)
    editor.commands.setTextSelection(1);

    const barHost = document.createElement('div');
    document.body.appendChild(barHost);
    const barRoot = createRoot(barHost);
    act(() => {
      barRoot.render(<EditFormattingBar editor={editor} />);
    });

    const highlightBtn = barHost.querySelector(
      'button[aria-label="Highlight"]',
    ) as HTMLButtonElement;
    expect(highlightBtn).not.toBeNull();

    // Clicking Highlight with empty selection turns on highlighter brush mode
    act(() => {
      highlightBtn.click();
    });
    expect(highlightBtn.getAttribute('data-brush-active')).toBe('true');
    expect(editor.view.dom.classList.contains('vn-brush-mode')).toBe(true);

    // Drag across "Drag across" -> releasing pointer applies Amber highlight and collapses selection
    const pEl = editor.view.dom.querySelector('p') as HTMLElement;
    act(() => {
      pEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      editor.commands.setTextSelection({ from: 1, to: 12 });
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    expect(editorHost.querySelector('mark.vn-hl[data-hl-color="amber"]')?.textContent).toBe(
      'Drag across',
    );
    expect(editor.state.selection.empty).toBe(true);
    expect(highlightBtn.getAttribute('data-brush-active')).toBe('true');

    // Switch color to Green while in brush mode and drag across "paint"
    const colorTrigger = barHost.querySelector(
      'button[aria-label="Highlight color"]',
    ) as HTMLButtonElement;
    act(() => {
      colorTrigger.click();
    });
    const greenSwatch = document.body.querySelector(
      'button[aria-label="Green highlight"]',
    ) as HTMLButtonElement;
    act(() => {
      greenSwatch.click();
    });
    act(() => {
      pEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      editor.commands.setTextSelection({ from: 22, to: 27 });
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    expect(editorHost.querySelector('mark.vn-hl[data-hl-color="green"]')?.textContent).toBe('paint');
    expect(editor.state.selection.empty).toBe(true);

    // Close swatches popover, then Escape exits brush mode cleanly
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(highlightBtn.getAttribute('data-brush-active')).toBeNull();
    expect(editor.view.dom.classList.contains('vn-brush-mode')).toBe(false);

    act(() => {
      barRoot.unmount();
    });
    barHost.remove();
    editor.destroy();
    editorHost.remove();
  });

  it('opens Word-style Apple EditorContextMenu on right-click in edit mode, applies formatting/block/clipboard actions, and stays closed in live mode', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const blocks: NoteBlock[] = [
      makeBlock({ id: 'b_ctx', sortKey: 'a0', contentMd: 'Right click formatted line' }),
    ];

    // Live mode: right-click must NOT open custom context menu
    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_ctx"
          revision={1}
          hydrateGeneration={1}
          blocks={blocks}
          pendingPatch={null}
          mode="live"
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
          onEditBlock={vi.fn()}
          onLockBlock={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const liveProse = container.querySelector('.ProseMirror') as HTMLElement;
    act(() => {
      liveProse.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 180, clientY: 200 }),
      );
    });
    expect(document.body.querySelector('[data-testid="editor-context-menu"]')).toBeNull();

    // Switch to Edit mode
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_ctx"
          revision={1}
          hydrateGeneration={1}
          blocks={blocks}
          pendingPatch={null}
          mode="edit"
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
          onEditBlock={vi.fn()}
          onLockBlock={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const capturedEditor = setEditableSpy.mock.instances[0] as Editor;
    expect(capturedEditor).toBeDefined();
    capturedEditor.commands.setTextSelection({ from: 1, to: 12 });

    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copied = text;
        }),
        readText: vi.fn(async () => 'Pasted'),
      },
    });

    const editProse = container.querySelector('.ProseMirror') as HTMLElement;

    // Shift+Right-Click leaves native browser menu untouched
    act(() => {
      editProse.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          shiftKey: true,
          clientX: 180,
          clientY: 200,
        }),
      );
    });
    expect(document.body.querySelector('[data-testid="editor-context-menu"]')).toBeNull();

    // Regular right-click opens custom Word-style Apple context menu
    act(() => {
      editProse.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 180, clientY: 200 }),
      );
    });
    const menu = document.body.querySelector('[data-testid="editor-context-menu"]') as HTMLElement;
    expect(menu).not.toBeNull();

    // Apply Bold and Green highlight right from the context menu
    const boldItem = menu.querySelector('button[aria-label="Bold"]') as HTMLButtonElement;
    const greenItem = menu.querySelector('button[aria-label="Green highlight"]') as HTMLButtonElement;
    act(() => {
      boldItem.click();
      greenItem.click();
    });
    expect(capturedEditor.isActive('bold')).toBe(true);
    expect(capturedEditor.isActive('highlight', { color: 'green' })).toBe(true);

    // Copy selected text via context menu -> copies and closes menu
    const copyBtn = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find(
      (b) => b.textContent?.includes('Copy'),
    );
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(copied).toBe('Right click');
    expect(document.body.querySelector('[data-testid="editor-context-menu"]')).toBeNull();

    // Re-open menu and transform block to Heading 2
    act(() => {
      editProse.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 180, clientY: 200 }),
      );
    });
    const menu2 = document.body.querySelector('[data-testid="editor-context-menu"]') as HTMLElement;
    const h2Btn = menu2.querySelector('button[aria-label="Heading 2"]') as HTMLButtonElement;
    act(() => {
      h2Btn.click();
    });
    expect(capturedEditor.isActive('heading', { level: 2 })).toBe(true);
    expect(document.body.querySelector('[data-testid="editor-context-menu"]')).toBeNull();
  });
});
