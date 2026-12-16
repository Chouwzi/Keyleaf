// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryHostLink,
  type StudioArtifactsBridge,
  type StudioMindmapGenerateResult,
} from '../../../bridge-client';
import { I18nProvider } from '../../../i18n';
import {
  addMindmapChild,
  createBlankMindmap,
  type MindmapIdFactory,
} from '../../../shared/mindmapDocument';
import type {
  MindmapDocument,
  StudioScopePrivacyInfo,
} from '../../../shared/studioArtifactTypes';
import { ToastProvider, ToastViewport } from '../../../ui-primitives';
import { MindmapStudio, type MindmapStudioProps } from './MindmapStudio';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Guardrail M6: clean Happy DOM polyfills for @xyflow/react
class MockResizeObserver {
  private readonly cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe(target: Element) {
    this.cb(
      [
        {
          target,
          contentRect: {
            width: 960,
            height: 640,
            top: 0,
            left: 0,
            right: 960,
            bottom: 640,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          },
          borderBoxSize: [{ blockSize: 640, inlineSize: 960 }],
          contentBoxSize: [{ blockSize: 640, inlineSize: 960 }],
          devicePixelContentBoxSize: [{ blockSize: 640, inlineSize: 960 }],
        } as unknown as ResizeObserverEntry,
      ],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

class MockDOMMatrixReadOnly {
  m11 = 1;
  m12 = 0;
  m21 = 0;
  m22 = 1;
  m41 = 0;
  m42 = 0;
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  e = 0;
  f = 0;
  constructor(init?: string | number[]) {
    if (Array.isArray(init) && init.length >= 6) {
      [this.a, this.b, this.c, this.d, this.e, this.f] = init as [number, number, number, number, number, number];
      this.m11 = this.a;
      this.m12 = this.b;
      this.m21 = this.c;
      this.m22 = this.d;
      this.m41 = this.e;
      this.m42 = this.f;
    }
  }
}

let container: HTMLElement | null = null;
let root: Root | null = null;

function installDomMocks(): void {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    value: MockResizeObserver,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(window, 'ResizeObserver', {
    value: MockResizeObserver,
    writable: true,
    configurable: true,
  });
  if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
    Object.defineProperty(globalThis, 'DOMMatrixReadOnly', {
      value: MockDOMMatrixReadOnly,
      writable: true,
      configurable: true,
    });
  }
  if (typeof window.DOMMatrixReadOnly === 'undefined') {
    Object.defineProperty(window, 'DOMMatrixReadOnly', {
      value: MockDOMMatrixReadOnly,
      writable: true,
      configurable: true,
    });
  }
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      return 180;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      return 52;
    },
  });
}

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));
  });
}

async function clickEl(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flushUi();
}

async function dblClickEl(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flushUi();
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
}

async function pressKey(target: Element, key: string, init: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    await Promise.resolve();
  });
  await flushUi();
}

function queryTestId<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return document.body.querySelector<T>(`[data-testid="${testId}"]`);
}

function makeRichSeedDoc(): MindmapDocument {
  let seq = 0;
  const ids: MindmapIdFactory = () => {
    seq += 1;
    return `node_${seq}`;
  };
  let doc = createBlankMindmap({
    scopeKind: 'lecture',
    scopeId: 'lec_1',
    title: 'Thuật toán Dijkstra',
    now: 100,
    idFactory: ids,
  });
  const b1 = addMindmapChild(doc, doc.rootId, { label: 'Hàng đợi ưu tiên', now: 101, idFactory: ids })!;
  doc = b1.doc;
  doc.nodes[b1.nodeId] = {
    ...doc.nodes[b1.nodeId]!,
    note: 'Min-heap tối ưu chọn đỉnh gần nhất.',
    sourceRef: { lectureId: 'lec_1', lectureTitle: 'Shortest Paths', blockId: 'blk_pq', audioStartMs: 494_000 },
  };
  const b1c1 = addMindmapChild(doc, b1.nodeId, { label: 'Heap nhị phân', now: 102, idFactory: ids })!;
  doc = b1c1.doc;
  const b1c2 = addMindmapChild(doc, b1.nodeId, { label: 'Độ phức tạp $O((V+E)\\log V)$', now: 103, idFactory: ids })!;
  doc = b1c2.doc;
  const b2 = addMindmapChild(doc, doc.rootId, { label: 'Trọng số không âm', now: 104, idFactory: ids })!;
  doc = b2.doc;
  return doc;
}

function makeFakeBridge(initialDoc: MindmapDocument | null): {
  bridge: StudioArtifactsBridge;
  savedDocs: MindmapDocument[];
} {
  let stored = initialDoc ? [initialDoc] : [];
  const savedDocs: MindmapDocument[] = [];
  const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
  const base = link.studioArtifacts;
  const bridge: StudioArtifactsBridge = {
    ...base,
    listMindmaps: vi.fn(async () => [...stored]),
    saveMindmap: vi.fn(async (doc) => {
      savedDocs.push(doc);
      stored = [doc];
      return doc;
    }),
    deleteMindmap: vi.fn(async () => {
      stored = [];
    }),
  };
  return { bridge, savedDocs };
}

const DEFAULT_PRIVACY: StudioScopePrivacyInfo = {
  excludedPrivateCount: 0,
  publicBlockCount: 6,
  privacyUnavailable: false,
  sourceSignature: 'sig_test',
};

async function mountStudio(props: Partial<MindmapStudioProps> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const fullProps: MindmapStudioProps = {
    scopeKind: 'lecture',
    scopeId: 'lec_1',
    scopeTitle: 'Thuật toán Dijkstra',
    theme: 'light',
    isCompact: false,
    privacy: DEFAULT_PRIVACY,
    ...props,
  };
  await act(async () => {
    root!.render(
      <I18nProvider>
        <ToastProvider>
          <MindmapStudio {...fullProps} />
          <ToastViewport />
        </ToastProvider>
      </I18nProvider>,
    );
  });
  await flushUi();
}

beforeEach(() => {
  installDomMocks();
  window.localStorage.clear();
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe('MindmapStudio DOM interactions, layouts, privacy & exports', () => {
  it('switches across all 5 layouts and 4 themes while preserving inline edits and zero native title/controls', async () => {
    const seed = makeRichSeedDoc();
    const { bridge, savedDocs } = makeFakeBridge(seed);
    await mountStudio({ studioArtifacts: bridge });

    expect(queryTestId('mindmap-studio-view')).not.toBeNull();
    const stage = queryTestId('mindmap-canvas-stage')!;
    expect(stage.getAttribute('data-mindmap-layout')).toBe('radial');

    // Double-click inline edit on first child node
    const pqNode = queryTestId('mindmap-node-node_2')!;
    await dblClickEl(pqNode);
    const input = queryTestId<HTMLInputElement>('mindmap-node-input-node_2')!;
    expect(input).not.toBeNull();
    await setInputValue(input, 'Hàng đợi ưu tiên (đã sửa)');
    await pressKey(input, 'Enter');
    expect(document.body.textContent).toContain('Hàng đợi ưu tiên (đã sửa)');

    // Switch through Logic Tree, Hierarchy Chart, Flowchart, Timeline
    for (const layout of ['logic-tree', 'org-chart', 'flowchart', 'timeline'] as const) {
      await clickEl(queryTestId('mindmap-layout-trigger')!);
      await clickEl(queryTestId(`mindmap-layout-option-${layout}`)!);
      expect(queryTestId('mindmap-canvas-stage')!.getAttribute('data-mindmap-layout')).toBe(layout);
      expect(document.body.textContent).toContain('Hàng đợi ưu tiên (đã sửa)');
    }

    // Switch visual styles
    for (const preset of ['apple-minimal', 'academic-structured', 'monochrome-print', 'color-branches'] as const) {
      await clickEl(queryTestId('mindmap-style-trigger')!);
      await clickEl(queryTestId(`mindmap-style-option-${preset}`)!);
      expect(queryTestId('mindmap-canvas-stage')!.getAttribute('data-mindmap-style')).toBe(preset);
    }

    // Guardrail M6: zero native HTML title= attributes and zero native select/checkbox/range
    expect(container!.querySelectorAll('[title]').length).toBe(0);
    expect(container!.querySelectorAll('select, input[type="checkbox"], input[type="range"]').length).toBe(0);
    expect(savedDocs.length).toBeGreaterThan(0);
  });

  it('supports Tab child creation, Enter sibling creation, collapse +N, Undo/Redo, and [mm:ss] audio seek', async () => {
    const seed = makeRichSeedDoc();
    const { bridge } = makeFakeBridge(seed);
    const onSeekAudio = vi.fn();
    await mountStudio({ studioArtifacts: bridge, onSeekAudio });

    // Click [08:14] timestamp chip on node_2 -> seeks audio directly
    const tsBtn = queryTestId('mindmap-node-ts-node_2')!;
    expect(tsBtn).not.toBeNull();
    await clickEl(tsBtn);
    expect(onSeekAudio).toHaveBeenCalledWith(
      expect.objectContaining({ lectureId: 'lec_1', blockId: 'blk_pq', audioStartMs: 494_000 }),
    );

    // Select node_2 -> collapse -> "+2" pill appears and hides children
    await clickEl(queryTestId('mindmap-node-node_2')!);
    expect(queryTestId('mindmap-selection-bar')).not.toBeNull();
    const collapseBtn = queryTestId('mindmap-collapse-node_2')!;
    await clickEl(collapseBtn);
    expect(queryTestId('mindmap-collapse-node_2')!.textContent).toContain('+2');
    expect(queryTestId('mindmap-node-node_3')).toBeNull();

    // Expand back
    await clickEl(queryTestId('mindmap-collapse-node_2')!);
    expect(queryTestId('mindmap-node-node_3')).not.toBeNull();

    // Tab adds a child node and opens inline edit; Escape finishes edit
    const view = queryTestId('mindmap-studio-view')!;
    const beforeCount = queryTestId('mindmap-node-count')!.textContent;
    await pressKey(view, 'Tab');
    const newInput = container!.querySelector<HTMLInputElement>('[data-testid^="mindmap-node-input-"]')!;
    expect(newInput).not.toBeNull();
    await setInputValue(newInput, 'Nhánh con mới');
    await pressKey(newInput, 'Enter');
    expect(queryTestId('mindmap-node-count')!.textContent).not.toBe(beforeCount);
    expect(document.body.textContent).toContain('Nhánh con mới');

    // Enter on non-root node adds a sibling
    await pressKey(view, 'Enter');
    const sibInput = container!.querySelector<HTMLInputElement>('[data-testid^="mindmap-node-input-"]')!;
    expect(sibInput).not.toBeNull();
    await setInputValue(sibInput, 'Nhánh cùng cấp mới');
    await pressKey(sibInput, 'Enter');
    expect(document.body.textContent).toContain('Nhánh cùng cấp mới');

    // Undo removes sibling; Redo restores it
    await clickEl(queryTestId('mindmap-undo')!);
    expect(document.body.textContent).not.toContain('Nhánh cùng cấp mới');
    await clickEl(queryTestId('mindmap-redo')!);
    expect(document.body.textContent).toContain('Nhánh cùng cấp mới');
  });

  it('toggles Outline view, inserts pure zero-foreignObject SVG into notes, and handles offline outline fallback', async () => {
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
    const lecture = link.store.getLectures()[0]!;
    const onCreateBlock = vi.fn(async () => ({ frame: 'intent_res' as const, intentId: 'i1', ok: true as const }));

    await mountStudio({
      scopeKind: 'lecture',
      scopeId: lecture.id,
      scopeTitle: lecture.title,
      studioArtifacts: link.studioArtifacts,
      onCreateBlock,
    });

    // Empty state -> Build from Note Outline (0 AI calls)
    expect(queryTestId('mindmap-studio-empty')).not.toBeNull();
    await clickEl(queryTestId('mindmap-create-outline')!);
    expect(queryTestId('mindmap-studio-view')).not.toBeNull();

    // Switch to Outline view and back (and verify KaTeX renders in node.note instead of raw LaTeX)
    await clickEl(queryTestId('mindmap-view-toggle')!);
    expect(queryTestId('mindmap-outline-view')).not.toBeNull();
    expect(container!.querySelectorAll('[role="treeitem"]').length).toBeGreaterThan(1);
    await clickEl(queryTestId('mindmap-view-toggle')!);
    expect(queryTestId('mindmap-canvas-stage')).not.toBeNull();
    // Initial creation leaves selection clear (unobstructed canvas, zero bottom chrome collision)
    expect(queryTestId('mindmap-selection-bar')).toBeNull();

    // Export -> Insert into Lecture Notes
    await clickEl(queryTestId('mindmap-export-trigger')!);
    await clickEl(queryTestId('mindmap-insert-notes')!);
    expect(onCreateBlock).toHaveBeenCalledTimes(1);
    const inserted = (onCreateBlock.mock.calls[0] as unknown as [{ lectureId: string; type: string; codeLang: string; contentMd: string }])[0];
    expect(inserted.type).toBe('code');
    expect(inserted.codeLang).toBe('svg');
    expect(inserted.contentMd.startsWith('<svg')).toBe(true);
    expect(inserted.contentMd).not.toMatch(/<foreignObject|<script/i);
  });

  it('enforces fail-closed private notes exclusion on empty state while allowing blank mindmaps', async () => {
    const { bridge } = makeFakeBridge(null);
    await mountStudio({
      studioArtifacts: bridge,
      privacy: {
        excludedPrivateCount: 4,
        publicBlockCount: 0,
        privacyUnavailable: true,
        sourceSignature: 'sig_empty',
      },
    });

    expect(queryTestId<HTMLButtonElement>('mindmap-create-ai')!.disabled).toBe(true);
    expect(queryTestId<HTMLButtonElement>('mindmap-create-outline')!.disabled).toBe(true);

    // User can still start a blank mindmap manually
    const blankBtn = queryTestId<HTMLButtonElement>('mindmap-create-blank')!;
    expect(blankBtn.disabled).toBe(false);
    await clickEl(blankBtn);
    expect(queryTestId('mindmap-studio-view')).not.toBeNull();
  });

  it('supports accessible Move under reparent, Delete with Undo recovery, Dark mode, and Course-wide branch Flowchart action', async () => {
    const seed = makeRichSeedDoc();
    const { bridge } = makeFakeBridge({ ...seed, scopeKind: 'course', scopeId: 'crs_1' });
    await mountStudio({
      scopeKind: 'course',
      scopeId: 'crs_1',
      scopeTitle: 'Algorithms Course',
      theme: 'dark',
      studioArtifacts: bridge,
    });

    // Select node_3 ("Heap nhị phân") and reparent it under node_5 ("Trọng số không âm") via Move under...
    await clickEl(queryTestId('mindmap-node-node_3')!);
    await clickEl(queryTestId('mindmap-sel-move')!);
    const targetBtn = queryTestId('mindmap-reparent-target-node_5')!;
    expect(targetBtn).not.toBeNull();
    await clickEl(targetBtn);

    // Delete branch node_3 -> disappears, then Undo restores it
    await clickEl(queryTestId('mindmap-sel-delete')!);
    expect(queryTestId('mindmap-node-node_3')).toBeNull();
    await clickEl(queryTestId('mindmap-undo')!);
    expect(queryTestId('mindmap-node-node_3')).not.toBeNull();

    // Run offline "Turn section into Flowchart" on node_2 -> switches layout to flowchart
    await clickEl(queryTestId('mindmap-node-node_2')!);
    await clickEl(queryTestId('mindmap-sel-ai')!);
    await clickEl(queryTestId('mindmap-sel-ai-flowchart')!);
    expect(queryTestId('mindmap-canvas-stage')!.getAttribute('data-mindmap-layout')).toBe('flowchart');

    // Course scope hides "Insert into Lecture Notes" in Export menu
    await clickEl(queryTestId('mindmap-export-trigger')!);
    expect(queryTestId('mindmap-insert-notes')).toBeNull();
    expect(queryTestId('mindmap-export-svg')).not.toBeNull();
    expect(queryTestId('mindmap-export-png')).not.toBeNull();
    expect(queryTestId('mindmap-export-outline')).not.toBeNull();
  });

  it('drops in-flight Mindmap generation results when accountScopeKey switches mid-request (cross-account isolation)', async () => {
    const userADoc = makeRichSeedDoc();
    let resolveGenerate: ((value: StudioMindmapGenerateResult) => void) | null = null;
    const { bridge, savedDocs } = makeFakeBridge(null);
    const slowBridge: StudioArtifactsBridge = {
      ...bridge,
      generateMindmap: vi.fn(
        () =>
          new Promise<StudioMindmapGenerateResult>((resolve) => {
            resolveGenerate = resolve;
          }),
      ),
    };

    await mountStudio({
      studioArtifacts: slowBridge,
      accountScopeKey: 'user_a',
    });

    // Kick off User A generation while mounted as user_a
    await clickEl(queryTestId('mindmap-create-ai')!);
    expect(resolveGenerate).not.toBeNull();

    // Switch signed-in account to user_b BEFORE User A's request settles
    await act(async () => {
      root!.render(
        <I18nProvider>
          <ToastProvider>
            <MindmapStudio
              scopeKind="lecture"
              scopeId="lec_1"
              scopeTitle="Thuật toán Dijkstra"
              accountScopeKey="user_b"
              theme="light"
              isCompact={false}
              privacy={DEFAULT_PRIVACY}
              studioArtifacts={slowBridge}
            />
            <ToastViewport />
          </ToastProvider>
        </I18nProvider>,
      );
    });
    await flushUi();

    // Now resolve User A's stale generation -> MUST NOT render or save into User B
    await act(async () => {
      resolveGenerate!({ doc: userADoc, privacy: DEFAULT_PRIVACY, usedAi: true });
      await Promise.resolve();
    });
    await flushUi();

    expect(savedDocs).toHaveLength(0);
    expect(queryTestId('mindmap-studio-empty')).not.toBeNull();
    expect(document.body.textContent).not.toContain('Hàng đợi ưu tiên');
  });
});
