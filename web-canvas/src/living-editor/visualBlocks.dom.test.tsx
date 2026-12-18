// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import type { PlaybackTelemetryPayload } from '../bridge-client/hostLink';
import { AudioBookmarkNode } from './extensions/AudioBookmarkNode';
import { TableBlockNode } from './extensions/TableBlockNode';
import { VisualBlockNode } from './extensions/VisualBlockNode';
import {
  blockToTipTapNode,
  createLivingEditor,
  extractBlockContentMd,
  highlightCodeSync,
  LivingEditor,
} from './index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function makeBlock(overrides: Partial<NoteBlock>): NoteBlock {
  return {
    id: 'blk_1',
    lectureId: 'lec_1',
    sortKey: 'a0',
    type: 'paragraph',
    contentMd: 'Plain text',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 65_000,
    audioEndMs: 70_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  nativeSetter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.dispatchEvent(new Event('change', { bubbles: true }));
}

function mockClipboard(): { getCopied: () => string[] } {
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: vi.fn(async (text: string) => {
        copied.push(text);
      }),
    },
  });
  return { getCopied: () => copied };
}

async function renderAudioBookmark(
  bookmark: NoteBlock,
  onSeekAudio: (lectureId: string, positionMs: number) => void,
  activePlaybackMs: number | null = null,
  telemetry?: {
    observe?: (cb: (p: PlaybackTelemetryPayload) => void) => () => void;
    getLatest?: () => PlaybackTelemetryPayload | null;
  },
): Promise<HTMLElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <LivingEditor
        lectureId="lec_1"
        revision={1}
        hydrateGeneration={1}
        blocks={[bookmark]}
        pendingPatch={null}
        mode="live"
        theme="light"
        activePlaybackMs={activePlaybackMs}
        highlightedBlockId={null}
        onSeekAudio={onSeekAudio}
        observePlaybackTelemetry={telemetry?.observe}
        getLatestPlaybackTelemetry={telemetry?.getLatest}
        onEditBlock={vi.fn()}
      />,
    );
    await Promise.resolve();
  });
  return container;
}

/** Flushes queued `requestAnimationFrame` callbacks deterministically (no timer-order races). */
async function flushAnimationFrames(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  });
}

function makeTelemetry(positionMs: number, lectureId: string | null = 'lec_1'): PlaybackTelemetryPayload {
  return { lectureId, positionMs, durationMs: 600_000, isPlaying: true, speed: 1 };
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

describe('AudioBookmarkNode', () => {
  it('seeks to the missed chunk start and keeps the visible card text as its accessible name', async () => {
    const onSeekAudio = vi.fn();
    const bookmark = makeBlock({
      id: 'audio-bookmark-seek-start',
      type: 'audio_bookmark',
      contentMd: 'Saved audio clip · Retry failed',
      audioStartMs: 40_000,
      audioEndMs: 52_000,
    });

    await renderAudioBookmark(bookmark, onSeekAudio);

    expect(AudioBookmarkNode.name).toBe('audioBookmark');
    const cardButton = container!.querySelector('.vn-block-content button') as HTMLButtonElement;
    expect(cardButton.textContent).toContain('Saved audio clip · Retry failed');
    const tsChip = container!.querySelector('.vn-ts-chip') as HTMLButtonElement;
    expect(tsChip?.textContent?.trim()).toBe('00:40');
    expect(cardButton.hasAttribute('aria-label')).toBe(false);

    act(() => cardButton.click());
    expect(onSeekAudio).toHaveBeenLastCalledWith('lec_1', 40_000);

    act(() => tsChip.click());
    expect(onSeekAudio).toHaveBeenLastCalledWith('lec_1', 38_000);
  });

  it('highlights the saved clip while playback is inside its audio interval', async () => {
    const bookmark = makeBlock({
      id: 'audio-bookmark-active-playback',
      type: 'audio_bookmark',
      contentMd: 'Saved audio clip',
      audioStartMs: 40_000,
      audioEndMs: 52_000,
    });

    await renderAudioBookmark(bookmark, vi.fn(), 45_000);
    await flushAnimationFrames();

    expect(
      container!
        .querySelector('[data-block-id="audio-bookmark-active-playback"]')
        ?.getAttribute('data-active-playback'),
    ).toBe('true');
  });

  it('keeps the highlight when playback telemetry advances before the first animation frame', async () => {
    const bookmark = makeBlock({
      id: 'audio-bookmark-telemetry-race',
      type: 'audio_bookmark',
      contentMd: 'Saved audio clip',
      audioStartMs: 40_000,
      audioEndMs: 52_000,
    });
    // Mirrors WorkspaceShell: `activePlaybackMs` stays null and positions arrive only through the
    // telemetry subscription, so no React re-render happens and the pending rAF is never cancelled.
    let latest = makeTelemetry(41_000);
    let pushTelemetry: ((p: PlaybackTelemetryPayload) => void) | null = null;
    await renderAudioBookmark(bookmark, vi.fn(), null, {
      observe: (cb) => {
        pushTelemetry = cb;
        return () => {};
      },
      getLatest: () => latest,
    });
    const blockEl = container!.querySelector('[data-block-id="audio-bookmark-telemetry-race"]');

    // A telemetry push newer than the one the effect captured must survive the frame callback.
    latest = makeTelemetry(51_000);
    await flushAnimationFrames();
    expect(blockEl?.getAttribute('data-active-playback')).toBe('true');

    // Once playback leaves the interval the subscription removes the highlight.
    latest = makeTelemetry(60_000);
    act(() => pushTelemetry?.(makeTelemetry(60_000)));
    expect(blockEl?.hasAttribute('data-active-playback')).toBe(false);

    // Re-entering the interval from the same push path restores it.
    latest = makeTelemetry(44_000);
    act(() => pushTelemetry?.(makeTelemetry(44_000)));
    expect(blockEl?.getAttribute('data-active-playback')).toBe('true');
  });

  it('re-reads telemetry inside the deferred frame instead of replaying a stale snapshot', async () => {
    const bookmark = makeBlock({
      id: 'audio-bookmark-stale-snapshot',
      type: 'audio_bookmark',
      contentMd: 'Saved audio clip',
      audioStartMs: 40_000,
      audioEndMs: 52_000,
    });
    // Hold every frame callback so the effect's captured snapshot is still pending when telemetry
    // moves. The effect captures 58_000 (outside the 40_000-52_000 clip); telemetry then pushes
    // 44_000 (inside it) before the frame runs. Replaying the captured value would clear the
    // attribute; re-reading telemetry keeps it.
    const pendingFrames: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(globalThis, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        pendingFrames.push(cb);
        return pendingFrames.length;
      });

    let latest = makeTelemetry(58_000);
    let pushTelemetry: ((p: PlaybackTelemetryPayload) => void) | null = null;
    try {
      await renderAudioBookmark(bookmark, vi.fn(), null, {
        observe: (cb) => {
          pushTelemetry = cb;
          return () => {};
        },
        getLatest: () => latest,
      });
      const blockEl = container!.querySelector('[data-block-id="audio-bookmark-stale-snapshot"]');
      expect(blockEl?.hasAttribute('data-active-playback')).toBe(false);

      latest = makeTelemetry(44_000);
      act(() => pushTelemetry?.(makeTelemetry(44_000)));
      expect(blockEl?.getAttribute('data-active-playback')).toBe('true');

      // Now the deferred frame runs with the newer telemetry available.
      await act(async () => {
        for (const cb of pendingFrames.splice(0)) cb(0);
      });
      expect(blockEl?.getAttribute('data-active-playback')).toBe('true');
    } finally {
      rafSpy.mockRestore();
    }
  });
});

describe('Task 3: Interactive TableBlockNode & VisualBlockNode (SVG diagrams & charts)', () => {
  it('exports TableBlockNode and VisualBlockNode extensions and highlights xml/svg/json/chart synchronously', () => {
    expect(TableBlockNode.name).toBe('tableBlock');
    expect(VisualBlockNode.name).toBe('visualBlock');

    for (const lang of ['xml', 'svg'] as const) {
      const html = highlightCodeSync('<svg viewBox="0 0 10 10"><rect width="10" /></svg>', lang, 'light');
      expect(html).toContain('<pre');
      expect(html).toContain('style="color:');
    }
    for (const lang of ['json', 'chart'] as const) {
      const html = highlightCodeSync('{"chartType": "bar", "series": []}', lang, 'dark');
      expect(html).toContain('<pre');
      expect(html).toContain('style="color:');
    }
  });

  it('renders a GFM table paragraph as TableBlockNode with alignments, math, highlights, seek, CSV/Markdown copy, and Edit popover', async () => {
    const { getCopied } = mockClipboard();
    const onSeekAudio = vi.fn();
    const onEditBlock = vi.fn();

    const tableMd = [
      '| Algorithm | Complexity | Notes |',
      '| :--- | :---: | ---: |',
      '| ==A* Search== | $f(n) = g(n) + h(n)$ | Optimal, "fast" [Bad](javascript:alert(1)) |',
      '| Dijkstra | $O(E \\log V)$ | $h(n) = 0$ |',
    ].join('\n');

    const blocks: NoteBlock[] = [
      makeBlock({
        id: 'blk_table_1',
        type: 'paragraph',
        audioStartMs: 92_000,
        contentMd: tableMd,
      }),
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // First mount in live mode (Edit button hidden)
    await act(async () => {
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
          onSeekAudio={onSeekAudio}
          onEditBlock={onEditBlock}
        />,
      );
      await Promise.resolve();
    });

    const tableCard = container.querySelector('.vn-table-card');
    expect(tableCard).not.toBeNull();
    expect(tableCard?.querySelector('button[aria-label="Edit table"]')).toBeNull();

    const headers = Array.from(tableCard!.querySelectorAll('thead th'));
    expect(headers).toHaveLength(3);
    expect(headers[0]?.textContent).toBe('Algorithm');
    expect((headers[0] as HTMLElement).style.textAlign).toBe('left');
    expect((headers[1] as HTMLElement).style.textAlign).toBe('center');
    expect((headers[2] as HTMLElement).style.textAlign).toBe('right');

    const rows = Array.from(tableCard!.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(2);
    const firstRowCells = Array.from(rows[0]!.querySelectorAll('td'));
    expect(firstRowCells[0]?.querySelector('mark.vn-hl')?.textContent).toBe('A* Search');
    expect(firstRowCells[1]?.querySelector('.katex')).not.toBeNull();
    expect((firstRowCells[1] as HTMLElement).style.textAlign).toBe('center');
    expect((firstRowCells[2] as HTMLElement).style.textAlign).toBe('right');
    expect(tableCard!.innerHTML).not.toContain('javascript:');
    expect(firstRowCells[2]?.querySelector('a')).toBeNull();

    // Timestamp chip seeks audio
    const tsChip = container.querySelector('[data-block-id="blk_table_1"] .vn-ts-chip') as HTMLButtonElement;
    expect(tsChip).not.toBeNull();
    expect(tsChip.textContent?.trim()).toBe('01:32');
    act(() => {
      tsChip.click();
    });
    expect(onSeekAudio).toHaveBeenCalledWith('lec_1', 90_000);

    // Copy CSV (RFC-4180 escaped quotes & commas)
    const copyCsvBtn = tableCard!.querySelector('button[aria-label="Copy CSV"]') as HTMLButtonElement;
    expect(copyCsvBtn).not.toBeNull();
    act(() => {
      copyCsvBtn.click();
    });
    expect(getCopied()[0]).toBe(
      [
        'Algorithm,Complexity,Notes',
        '==A* Search==,$f(n) = g(n) + h(n)$,"Optimal, ""fast"" [Bad](javascript:alert(1))"',
        'Dijkstra,$O(E \\log V)$,$h(n) = 0$',
      ].join('\n'),
    );

    // Copy Table (raw pipe-table text)
    const copyMdBtn = tableCard!.querySelector('button[aria-label="Copy Table"]') as HTMLButtonElement;
    expect(copyMdBtn).not.toBeNull();
    act(() => {
      copyMdBtn.click();
    });
    expect(getCopied()[1]).toBe(tableMd);

    // Switch to edit mode and test Edit popover
    await act(async () => {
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
          onSeekAudio={onSeekAudio}
          onEditBlock={onEditBlock}
        />,
      );
      await Promise.resolve();
    });

    const editBtn = container.querySelector('button[aria-label="Edit table"]') as HTMLButtonElement;
    expect(editBtn).not.toBeNull();
    act(() => {
      editBtn.click();
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-label="Edit Table"]');
    expect(dialog).not.toBeNull();
    const textarea = dialog!.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();

    // Invalid table disables Done button
    act(() => {
      setTextareaValue(textarea, 'Not a table at all');
    });
    const doneBtn = Array.from(dialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    expect(doneBtn).toBeDefined();
    expect(doneBtn.disabled).toBe(true);

    // Valid edited table saves back as paragraph with codeLang: null
    const updatedTableMd = [
      '| Algorithm | Time |',
      '| :--- | ---: |',
      '| BFS | $O(V + E)$ |',
    ].join('\n');
    act(() => {
      setTextareaValue(textarea, updatedTableMd);
    });
    expect(doneBtn.disabled).toBe(false);
    await act(async () => {
      doneBtn.click();
      await Promise.resolve();
    });

    expect(onEditBlock).toHaveBeenCalledWith({
      lectureId: 'lec_1',
      blockId: 'blk_table_1',
      type: 'paragraph',
      contentMd: updatedTableMd,
      codeLang: null,
    });
  });

  it('renders SVG visualBlock safely, toggles Visual/Code with Shiki XML, opens zoom lightbox, copies, downloads standalone SVG, and edits', async () => {
    const { getCopied } = mockClipboard();
    const onEditBlock = vi.fn();
    const onSeekAudio = vi.fn();

    const unsafeSvg = [
      '<svg viewBox="0 0 320 180" onload="alert(1)">',
      '  <title>Weighted Graph</title>',
      '  <script>window.__xss = true;</script>',
      '  <foreignObject><div>bad</div></foreignObject>',
      '  <circle cx="60" cy="90" r="24" fill="#2563eb" onclick="alert(2)" />',
      '  <text x="60" y="95" fill="#000">Start</text>',
      '</svg>',
    ].join('\n');

    const blocks: NoteBlock[] = [
      makeBlock({
        id: 'blk_svg_1',
        type: 'code',
        codeLang: 'svg',
        audioStartMs: 120_000,
        contentMd: unsafeSvg,
      }),
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={blocks}
          pendingPatch={null}
          mode="edit"
          theme="dark"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={onSeekAudio}
          onEditBlock={onEditBlock}
        />,
      );
      await Promise.resolve();
    });

    const card = container.querySelector('.vn-visual-card');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('Diagram');
    expect(card?.textContent).toContain('Weighted Graph');

    // Sanitized SVG in stage: zero <script>, zero <foreignObject>, zero onload/onclick
    const stage = card!.querySelector('.vn-svg-stage');
    expect(stage).not.toBeNull();
    expect(stage!.querySelector('svg')).not.toBeNull();
    expect(stage!.querySelector('script')).toBeNull();
    expect(stage!.querySelector('foreignObject')).toBeNull();
    expect(stage!.innerHTML).not.toContain('onload');
    expect(stage!.innerHTML).not.toContain('onclick');
    expect(stage!.querySelector('circle')).not.toBeNull();

    // Toggle Visual -> Code shows Shiki-highlighted XML source
    const codeRadio = Array.from(card!.querySelectorAll('[role="radio"]')).find(
      (el) => el.textContent?.trim() === 'Code',
    ) as HTMLButtonElement;
    expect(codeRadio).toBeDefined();
    act(() => {
      codeRadio.click();
    });
    const codeWrap = card!.querySelector('.vn-code-pre-wrap');
    expect(codeWrap).not.toBeNull();
    expect(codeWrap!.innerHTML).toContain('<pre');
    expect(codeWrap!.innerHTML).toContain('style="color:');
    expect(codeWrap!.textContent).toContain('Weighted Graph');

    // Toggle back to Visual
    const visualRadio = Array.from(card!.querySelectorAll('[role="radio"]')).find(
      (el) => el.textContent?.trim() === 'Visual',
    ) as HTMLButtonElement;
    act(() => {
      visualRadio.click();
    });
    expect(card!.querySelector('.vn-svg-stage svg')).not.toBeNull();

    // Copy source button
    const copyBtn = card!.querySelector('button[aria-label="Copy source"]') as HTMLButtonElement;
    expect(copyBtn).not.toBeNull();
    act(() => {
      copyBtn.click();
    });
    expect(getCopied()[0]).toBe(unsafeSvg);

    // Download SVG button emits standalone SVG blob without unresolved var(--...)
    let capturedBlob: Blob | null = null;
    const createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      capturedBlob = blob as Blob;
      return 'blob:vn-test-svg';
    });
    const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const downloadBtn = card!.querySelector('button[aria-label="Download SVG"]') as HTMLButtonElement;
    expect(downloadBtn).not.toBeNull();
    act(() => {
      downloadBtn.click();
    });
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(capturedBlob).not.toBeNull();
    const exportedText = await capturedBlob!.text();
    expect(exportedText).toContain('<svg');
    expect(exportedText).not.toContain('var(--');
    expect(exportedText).not.toContain('<script');
    revokeObjectURLSpy.mockRestore();

    // Expand opens CustomDialog lightbox with zoom controls 100%, 125%, 150%, 200%
    const expandBtn = card!.querySelector('button[aria-label="Expand visual"]') as HTMLButtonElement;
    expect(expandBtn).not.toBeNull();
    act(() => {
      expandBtn.click();
    });

    const lightbox = document.body.querySelector('[role="dialog"][aria-modal="true"]');
    expect(lightbox).not.toBeNull();
    expect(lightbox!.textContent).toContain('Weighted Graph');
    const zoomButtons = Array.from(lightbox!.querySelectorAll('[role="radiogroup"][aria-label="Zoom level"] [role="radio"]'));
    expect(zoomButtons.map((b) => b.textContent?.trim())).toEqual(['100%', '125%', '150%', '200%']);

    const lightboxCanvas = lightbox!.querySelector('.vn-lightbox-canvas') as HTMLElement;
    expect(lightboxCanvas.style.width).toBe('100%');
    act(() => {
      (zoomButtons[2] as HTMLButtonElement).click();
    });
    expect(lightboxCanvas.style.width).toBe('150%');

    // Timestamp chip seeks audio on visualBlock
    const tsChip = container.querySelector('[data-block-id="blk_svg_1"] .vn-ts-chip') as HTMLButtonElement;
    expect(tsChip).not.toBeNull();
    expect(tsChip.textContent?.trim()).toBe('02:00');
    act(() => {
      tsChip.click();
    });
    expect(onSeekAudio).toHaveBeenCalledWith('lec_1', 118_000);

    // Lightbox footer has Download SVG and Download PNG buttons
    const lightboxButtons = Array.from(lightbox!.querySelectorAll('button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(lightboxButtons).toContain('Download SVG');
    expect(lightboxButtons).toContain('Download PNG');

    // Download PNG rasterizes onto a 2x DPR offscreen canvas and triggers PNG download
    const origImage = globalThis.Image;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    const scaleSpy = vi.fn();
    const drawImageSpy = vi.fn();
    let pngCanvasSize: { width: number; height: number } | null = null;
    try {
      class MockImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_val: string) {
          this.onload?.();
        }
      }
      globalThis.Image = MockImage as unknown as typeof Image;
      HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
        scale: scaleSpy,
        drawImage: drawImageSpy,
      })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.toBlob = vi.fn(function (
        this: HTMLCanvasElement,
        cb: BlobCallback,
      ) {
        pngCanvasSize = { width: this.width, height: this.height };
        cb(new Blob(['png'], { type: 'image/png' }));
      });

      const downloadPngBtn = Array.from(lightbox!.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Download PNG',
      ) as HTMLButtonElement;
      act(() => {
        downloadPngBtn.click();
      });
      expect(pngCanvasSize).toEqual({ width: 640, height: 360 });
      expect(scaleSpy).toHaveBeenCalledWith(2, 2);
      expect(drawImageSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.Image = origImage;
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
    }

    // Close lightbox
    const closeBtn = lightbox!.querySelector('button[aria-label="Close"]') as HTMLButtonElement;
    act(() => {
      closeBtn.click();
    });
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();

    // Edit popover saves back as type: 'code', codeLang: 'svg'
    const editBtn = card!.querySelector('button[aria-label="Edit visual"]') as HTMLButtonElement;
    expect(editBtn).not.toBeNull();
    act(() => {
      editBtn.click();
    });
    const editDialog = document.body.querySelector('[role="dialog"][aria-label="Edit Diagram"]');
    expect(editDialog).not.toBeNull();
    const editTextarea = editDialog!.querySelector('textarea') as HTMLTextAreaElement;
    const updatedSvg =
      '<svg viewBox="0 0 200 100"><title>Updated Graph</title><rect x="10" y="10" width="80" height="40" fill="#059669" /></svg>';
    act(() => {
      setTextareaValue(editTextarea, updatedSvg);
    });
    const saveBtn = Array.from(editDialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });

    expect(onEditBlock).toHaveBeenCalledWith({
      lectureId: 'lec_1',
      blockId: 'blk_svg_1',
      type: 'code',
      contentMd: updatedSvg,
      codeLang: 'svg',
    });
  });

  it('scopes marker #arrow IDs uniquely across two SVG blocks in the same editor (and lightbox) without collision', async () => {
    const svgWithArrow = [
      '<svg viewBox="0 0 240 120">',
      '  <defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="6" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 Z" fill="#2563eb" /></marker></defs>',
      '  <line x1="20" y1="60" x2="200" y2="60" stroke="#2563eb" stroke-width="2" marker-end="url(#arrow)" />',
      '</svg>',
    ].join('\n');

    const blocks: NoteBlock[] = [
      makeBlock({ id: 'blk_graph_a', sortKey: 'a0', type: 'code', codeLang: 'svg', contentMd: svgWithArrow }),
      makeBlock({ id: 'blk_graph_b', sortKey: 'a1', type: 'code', codeLang: 'svg', contentMd: svgWithArrow }),
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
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
      await Promise.resolve();
    });

    const markers = Array.from(container.querySelectorAll('marker'));
    expect(markers).toHaveLength(2);
    const idA = markers[0]!.getAttribute('id');
    const idB = markers[1]!.getAttribute('id');
    expect(idA).toBeTruthy();
    expect(idB).toBeTruthy();
    expect(idA).not.toBe('arrow');
    expect(idB).not.toBe('arrow');
    expect(idA).not.toBe(idB);

    const lines = Array.from(container.querySelectorAll('line'));
    expect(lines[0]!.getAttribute('marker-end')).toBe(`url(#${idA})`);
    expect(lines[1]!.getAttribute('marker-end')).toBe(`url(#${idB})`);

    // Opening lightbox for block A also creates a distinct non-colliding marker ID
    const firstExpand = container.querySelector(
      '[data-block-id="blk_graph_a"] button[aria-label="Expand visual"]',
    ) as HTMLButtonElement;
    act(() => {
      firstExpand.click();
    });
    const allDocMarkerIds = Array.from(document.querySelectorAll('marker')).map((m) =>
      m.getAttribute('id'),
    );
    expect(allDocMarkerIds).toHaveLength(3);
    expect(new Set(allDocMarkerIds).size).toBe(3);
  });

  it('renders chart visualBlock via renderChartSpecToSvg and degrades cleanly on malformed chart JSON and malformed SVG', async () => {
    const validChartJson = JSON.stringify({
      chartType: 'bar',
      title: 'Throughput Comparison',
      labels: ['BFS', 'DFS', 'A*'],
      series: [{ name: 'Nodes Expanded', values: [120, 95, 42] }],
    });

    const blocks: NoteBlock[] = [
      makeBlock({
        id: 'blk_chart_ok',
        sortKey: 'a0',
        type: 'code',
        codeLang: 'chart',
        contentMd: validChartJson,
      }),
      makeBlock({
        id: 'blk_chart_bad',
        sortKey: 'a1',
        type: 'code',
        codeLang: 'chart',
        contentMd: '{ invalid json !!!',
      }),
      makeBlock({
        id: 'blk_svg_bad',
        sortKey: 'a2',
        type: 'code',
        codeLang: 'svg',
        contentMd: '<svg><unclosed></svg>',
      }),
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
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
      await Promise.resolve();
    });

    // Valid bar chart renders SVG + title
    const okCard = container.querySelector('[data-block-id="blk_chart_ok"] .vn-visual-card');
    expect(okCard).not.toBeNull();
    expect(okCard!.textContent).toContain('Chart');
    expect(okCard!.textContent).toContain('Throughput Comparison');
    expect(okCard!.querySelector('.vn-svg-stage svg')).not.toBeNull();
    expect(okCard!.querySelectorAll('.vn-svg-stage svg rect').length).toBeGreaterThanOrEqual(3);

    // Malformed chart JSON renders fallback without throwing, with View source & Edit source buttons
    const badChartCard = container.querySelector('[data-block-id="blk_chart_bad"] .vn-visual-card');
    expect(badChartCard).not.toBeNull();
    const chartFallback = badChartCard!.querySelector('.vn-visual-fallback');
    expect(chartFallback).not.toBeNull();
    const viewChartSourceBtn = Array.from(chartFallback!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'View source',
    ) as HTMLButtonElement;
    expect(viewChartSourceBtn).toBeDefined();
    const editChartSourceBtn = Array.from(chartFallback!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Edit source',
    ) as HTMLButtonElement;
    expect(editChartSourceBtn).toBeDefined();

    // Clicking View source switches to Code view showing raw malformed JSON
    act(() => {
      viewChartSourceBtn.click();
    });
    expect(badChartCard!.querySelector('.vn-code-pre-wrap')?.textContent).toContain('{ invalid json');

    // Malformed SVG renders fallback cleanly without throwing
    const badSvgCard = container.querySelector('[data-block-id="blk_svg_bad"] .vn-visual-card');
    expect(badSvgCard).not.toBeNull();
    expect(badSvgCard!.querySelector('.vn-visual-fallback')).not.toBeNull();
    expect(badSvgCard!.querySelector('.vn-svg-stage svg')).toBeNull();

    // Toggling theme light -> dark updates chart SVG palette fallbacks and Shiki code theme
    const lightSvg = okCard!.querySelector('.vn-svg-stage')?.innerHTML ?? '';
    expect(lightSvg).toContain('#2563eb');
    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={blocks}
          pendingPatch={null}
          mode="live"
          theme="dark"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
        />,
      );
      await Promise.resolve();
    });
    const darkSvg =
      container.querySelector('[data-block-id="blk_chart_ok"] .vn-svg-stage')?.innerHTML ?? '';
    expect(darkSvg).toContain('#60a5fa');
    expect(
      container.querySelector('[data-block-id="blk_chart_ok"] button[aria-label="Edit visual"]'),
    ).toBeNull();
  });

  it('round-trips tableBlock and visualBlock via extractBlockContentMd while leaving plain paragraphs and python code untouched', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tableMd = '| Key | Value |\n| --- | --- |\n| Speed | Fast |';
    const svgMd = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20" /></svg>';
    const chartMd = '{"chartType":"line","labels":["T1","T2"],"series":[{"name":"Score","values":[1,2]}]}';
    const plainMd = 'A regular paragraph with a | pipe character but no table.';
    const pyMd = 'def solve(x):\n    return x * 2';

    const blocks: NoteBlock[] = [
      makeBlock({ id: 'b_tbl', sortKey: 'a0', type: 'paragraph', contentMd: tableMd }),
      makeBlock({ id: 'b_svg', sortKey: 'a1', type: 'code', codeLang: 'svg', contentMd: svgMd }),
      makeBlock({ id: 'b_cht', sortKey: 'a2', type: 'code', codeLang: 'chart', contentMd: chartMd }),
      makeBlock({ id: 'b_txt', sortKey: 'a3', type: 'paragraph', contentMd: plainMd }),
      makeBlock({ id: 'b_py', sortKey: 'a4', type: 'code', codeLang: 'python', contentMd: pyMd }),
    ];

    expect(blockToTipTapNode(blocks[0]!).type).toBe('tableBlock');
    expect(blockToTipTapNode(blocks[1]!).type).toBe('visualBlock');
    expect(blockToTipTapNode(blocks[2]!).type).toBe('visualBlock');
    expect(blockToTipTapNode(blocks[3]!).type).toBe('paragraph');
    expect(blockToTipTapNode(blocks[4]!).type).toBe('codeBlock');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks,
      editable: false,
      onSeekAudio: vi.fn(),
    });

    expect(warnSpy).not.toHaveBeenCalled();
    expect(editor.state.doc.childCount).toBe(5);
    expect(editor.state.doc.child(0).type.name).toBe('tableBlock');
    expect(editor.state.doc.child(1).type.name).toBe('visualBlock');
    expect(editor.state.doc.child(2).type.name).toBe('visualBlock');
    expect(editor.state.doc.child(3).type.name).toBe('paragraph');
    expect(editor.state.doc.child(4).type.name).toBe('codeBlock');

    expect(extractBlockContentMd(editor.state.doc.child(0))).toEqual({
      type: 'paragraph',
      contentMd: tableMd,
      codeLang: null,
    });
    expect(extractBlockContentMd(editor.state.doc.child(1))).toEqual({
      type: 'code',
      contentMd: svgMd,
      codeLang: 'svg',
    });
    expect(extractBlockContentMd(editor.state.doc.child(2))).toEqual({
      type: 'code',
      contentMd: chartMd,
      codeLang: 'chart',
    });
    expect(extractBlockContentMd(editor.state.doc.child(3))).toEqual({
      type: 'paragraph',
      contentMd: plainMd,
      codeLang: null,
    });
    expect(extractBlockContentMd(editor.state.doc.child(4))).toEqual({
      type: 'code',
      contentMd: pyMd,
      codeLang: 'python',
    });

    editor.destroy();
  });
});
