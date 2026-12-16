// @vitest-environment happy-dom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  publishAcousticFrame,
  resetAcousticFeed,
  subscribeAcousticSpectrum,
} from '../bridge-client/live-browser/acousticFeed';
import { BrowserLiveAdapter } from '../bridge-client/live-browser/browserLiveAdapter';
import { PcNotebookStore } from '../bridge-client/live-browser/pcStorage';
import type { KotlinToWebMessage, NoteBlock } from '../bridge-client/types';
import { renderKatexSafe } from '../living-editor';
import { escapeMarkdownText } from '../shared/markdownText';
import { stripHeadingMarkdown } from '../shared/noteFormatting';
import { DesktopStudioRail } from './DesktopStudioRail';
import { extractCleanOutlineItems } from './studioOutline';
import { computeOrganicDropletRadii } from './dropletKinematics';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement | null = null;
let root: Root | null = null;

function mountElement(node: ReactElement): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(node);
  });
  return host;
}

describe('FluidSoundVisualizer, AcousticFeed, DesktopStudioRail & Summary Quality upgrades', () => {
  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    resetAcousticFeed();
    vi.restoreAllMocks();
  });

  it('publishes live 8-band acoustic spectrum frames and computes 24-node 360-degree outward radial-lobe deformation', () => {
    const received: number[] = [];
    const unsub = subscribeAcousticSpectrum((frame) => {
      received.push(frame.energy);
    });

    publishAcousticFrame([0.7, 0.65, 0.5, 0.4, 0.3, 0.2, 0.15, 0.1], true);
    expect(received.length).toBe(1);
    expect(received[0]!).toBeGreaterThan(0.35);
    unsub();

    const baseRadius = 48;
    const calmRadii = computeOrganicDropletRadii(baseRadius, [0, 0, 0, 0, 0, 0, 0, 0], 0, 1.2);
    const loudRadii = computeOrganicDropletRadii(
      baseRadius,
      [0.85, 0.8, 0.65, 0.55, 0.45, 0.3, 0.25, 0.2],
      0.72,
      1.2,
    );
    const previewRadii = computeOrganicDropletRadii(baseRadius, [], 0.72, 1.2);

    expect(calmRadii).toHaveLength(24);
    expect(loudRadii).toHaveLength(24);
    expect(previewRadii).toHaveLength(24);

    const avgCalm = calmRadii.reduce((a, b) => a + b, 0) / calmRadii.length;
    const avgLoud = loudRadii.reduce((a, b) => a + b, 0) / loudRadii.length;
    expect(avgLoud).toBeGreaterThan(avgCalm * 1.12);

    // Genuine outward-only multi-lobe deformation (NOT uniform scaling)
    const maxLoud = Math.max(...loudRadii);
    const minLoud = Math.min(...loudRadii);
    expect(maxLoud).toBeGreaterThan(baseRadius * 1.25);
    expect(minLoud).toBeGreaterThanOrEqual(baseRadius * 0.9);
    expect(maxLoud - minLoud).toBeGreaterThan(baseRadius * 0.18);

    // Preview fallback with flat/empty bands also produces multi-lobe outward morph
    const maxPreview = Math.max(...previewRadii);
    const minPreview = Math.min(...previewRadii);
    expect(maxPreview).toBeGreaterThan(baseRadius * 1.25);
    expect(minPreview).toBeGreaterThanOrEqual(baseRadius * 0.9);
    expect(maxPreview - minPreview).toBeGreaterThan(baseRadius * 0.18);

    const uniqueRounded = new Set(loudRadii.map((r) => r.toFixed(1)));
    expect(uniqueRounded.size).toBeGreaterThanOrEqual(8);
  });

  it('renders FluidSoundVisualizer canvas cleanly and honors prefers-reduced-motion with zero RAF', () => {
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

    const el = mountElement(
      <FluidSoundVisualizer
        active={true}
        rmsDb={-18}
        theme="light"
        variant="panel"
        previewUntilMs={Date.now() + 3200}
      />,
    );
    const canvas = el.querySelector('canvas[data-testid="fluid-sound-visualizer"]');
    expect(canvas).not.toBeNull();
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('triggers click-to-preview safely on the Voice Monitor orb in DesktopStudioRail', () => {
    const el = mountElement(
      <DesktopStudioRail
        theme="light"
        activeLecture={{
          id: 'lec_preview',
          courseId: 'c_1',
          title: 'Balanced Search Trees',
          startedAt: Date.now(),
          endedAt: null,
          durationMs: 600_000,
          audioPath: 'pc',
          status: 'COMPLETED',
        }}
        blocks={[]}
        audioStatus={{
          lectureId: null,
          captureState: 'IDLE',
          elapsedMs: 0,
          rmsDb: -60,
          pendingChunks: 0,
          isSilenced: false,
        }}
        playback={{
          lectureId: null,
          positionMs: 0,
          durationMs: 0,
          isPlaying: false,
          speed: 1,
        }}
        liveTranscript=""
        highlightedBlockId={null}
        onSelectHeading={vi.fn()}
      />,
    );

    const previewBtn = el.querySelector(
      'button[aria-label="Preview voice monitor"]',
    ) as HTMLButtonElement | null;
    expect(previewBtn).not.toBeNull();
    expect(previewBtn?.className).toContain('min-h-[44px]');
    expect(previewBtn?.className).toContain('min-w-[44px]');
    expect(previewBtn?.querySelector('canvas[data-testid="fluid-sound-visualizer"]')).not.toBeNull();

    expect(() => {
      act(() => {
        previewBtn!.click();
      });
    }).not.toThrow();
  });

  it('extracts clean lecture outline headings and navigates on click in DesktopStudioRail', () => {
    const blocks: NoteBlock[] = [
      {
        id: 'h_1',
        lectureId: 'lec_1',
        sortKey: 'a1',
        type: 'h2',
        contentMd: '**Dạng 3:** Tích vô hướng $\\vec{a} \\cdot \\vec{b}$ và ứng dụng',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 120_000,
        audioEndMs: 130_000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1,
      },
      {
        id: 'p_1',
        lectureId: 'lec_1',
        sortKey: 'a2',
        type: 'paragraph',
        contentMd: 'Nội dung chi tiết.',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 130_000,
        audioEndMs: 140_000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1,
      },
      {
        id: 'h_2',
        lectureId: 'lec_1',
        sortKey: 'a3',
        type: 'h3',
        contentMd: 'Ứng dụng quan trọng của tích vô hướng',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 145_000,
        audioEndMs: 155_000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1,
      },
    ];

    const outline = extractCleanOutlineItems(blocks);
    expect(outline).toHaveLength(2);
    expect(outline[0]!.title).toContain('Dạng 3: Tích vô hướng');
    expect(outline[0]!.title).not.toContain('**');
    const fileTitle = 'Summary: lecture_01.pdf #topic &#95;';
    const fileOutline = extractCleanOutlineItems([{ ...blocks[0]!, contentMd: escapeMarkdownText(fileTitle) }]);
    expect(fileOutline[0]?.title).toBe(fileTitle);
    const formattedOutline = extractCleanOutlineItems([{ ...blocks[0]!, contentMd: '## _Formatted heading_' }]);
    expect(formattedOutline[0]?.title).toBe('Formatted heading');

    // stripHeadingMarkdown preserves colored highlights like ==[blue](n log n)== (NOT turned into "blue"),
    // unwraps links like ==[blue](https://...)== and [Big O](https://...), strips <u>/<mark>/#/LaTeX, and keeps currency
    expect(stripHeadingMarkdown('### ==[blue](n log n)== Complexity')).toBe('(n log n) Complexity');
    expect(stripHeadingMarkdown('## ==[blue](https://example.com)== Link')).toBe('blue Link');
    expect(stripHeadingMarkdown('## <u>Key</u> <mark>Theorem</mark> \\(O(n)\\)')).toBe(
      'Key Theorem O(n)',
    );
    expect(stripHeadingMarkdown('## [AVL Trees](https://en.wikipedia.org/wiki/AVL_tree)')).toBe(
      'AVL Trees',
    );
    expect(stripHeadingMarkdown('## Budget $5 to $10 per seat')).toBe('Budget $5 to $10 per seat');

    const richOutline = extractCleanOutlineItems([
      {
        id: 'h_rich',
        lectureId: 'lec_1',
        sortKey: 'a9',
        type: 'h2',
        contentMd: '## ==[blue](n log n)== <u>Sorting</u> & \\(O(1)\\)',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 180_000,
        audioEndMs: 190_000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1,
      },
    ]);
    expect(richOutline[0]!.title).toBe('(n log n) Sorting & O(1)');

    const onSelectHeading = vi.fn();
    const el = mountElement(
      <DesktopStudioRail
        theme="light"
        activeLecture={{
          id: 'lec_1',
          courseId: 'c_1',
          title: 'Hình học Oxyz',
          startedAt: Date.now(),
          endedAt: null,
          durationMs: 1_380_000,
          audioPath: 'pc',
          status: 'RECORDING',
        }}
        blocks={blocks}
        audioStatus={{
          lectureId: 'lec_1',
          captureState: 'RECORDING',
          elapsedMs: 122_000,
          rmsDb: -22,
          pendingChunks: 0,
          isSilenced: false,
        }}
        playback={{
          lectureId: null,
          positionMs: 0,
          durationMs: 0,
          isPlaying: false,
          speed: 1,
        }}
        liveTranscript="Ta xét tích vô hướng của hai vectơ trong không gian."
        highlightedBlockId={null}
        onSelectHeading={onSelectHeading}
      />,
    );

    const buttons = Array.from(el.querySelectorAll('button'));
    const targetBtn = buttons.find((b) =>
      (b.textContent ?? '').includes('Ứng dụng quan trọng của tích vô hướng'),
    );
    expect(targetBtn).toBeDefined();
    act(() => {
      targetBtn!.click();
    });
    expect(onSelectHeading).toHaveBeenCalledWith('h_2');
  });

  it('promotes complex inline vector/radical fractions to display-style legibility in renderKatexSafe', () => {
    const complex = renderKatexSafe(
      '\\cos(\\vec{a}, \\vec{b}) = \\frac{\\vec{a}\\cdot\\vec{b}}{|\\vec{a}|\\cdot|\\vec{b}|}',
      false,
    );
    expect(complex.ok).toBe(true);
    expect(complex.html).toContain('displaystyle');
  });

  it('auto-titles default Session N lecture when first h1/h2 heading arrives', async () => {
    const backing = new Map<string, string>();
    const storageLike = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
    } as unknown as Storage;

    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    const adapter = new BrowserLiveAdapter({
      store: new PcNotebookStore({ storage: storageLike }),
      audioSessionFactory: (cb) => {
        emitChunk = (wav, startMs, endMs) => cb.onSpeechChunk({ wavBytes: wav, startMs, endMs });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockResolvedValue({
          rawContent: JSON.stringify({
            verbatim_heard: 'Hôm nay chúng ta sang dạng ba tích vô hướng và ứng dụng',
            no_lecture_content: false,
            ops: [
              {
                op: 'append_block',
                type: 'h2',
                content_md: 'Dạng 3: Tích vô hướng và ứng dụng',
              },
            ],
          }),
          latencyMs: 140,
        }),
        consolidateDrafts: vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 100 }),
      },
    });

    const messages: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => messages.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    adapter.send({
      type: 'SaveCourse',
      payload: { title: 'Toán 12', colorHex: '#2563EB', glossaryHint: '' },
    });
    const courseId = messages
      .filter((m) => m.type === 'HydrateState')
      .pop()!.payload.courses[0]!.id;
    adapter.send({ type: 'StartLecture', payload: { courseId, title: null } });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());

    await act(async () => {
      emitChunk!(new Uint8Array([1, 2, 3]), 0, 5000);
    });

    await vi.waitFor(() => {
      const latestHydrate = messages.filter((m) => m.type === 'HydrateState').pop()!;
      expect(latestHydrate.payload.lectures[0]!.title).toBe('Dạng 3: Tích vô hướng và ứng dụng');
    });
  });
});
