// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import uxRulesJson from '../../../contracts/lexicon/ux-rules.json';
import type { NoteBlock } from '../bridge-client/types';
import {
  deleteScreenCaptureAsset,
  getScreenCaptureAssetFile,
  putScreenCaptureAsset,
} from '../shared/lectureVisualStorage';
import {
  DEFAULT_SMART_CAPTURE_STATUS,
  parseScreenCapturePayload,
  SCREEN_CAPTURE_CODE_LANG,
  serializeScreenCapturePayload,
  type ScreenCaptureAssetMeta,
  type ScreenCaptureBlockPayload,
  type SmartCaptureStatusSnapshot,
} from '../shared/screenCapturePayload';
import { ToastProvider } from '../ui-primitives';
import { NotePrivacyControls } from '../workspace-views/NotePrivacyControls';
import {
  isSnapNowShortcut,
  SmartCaptureToolbarButton,
} from '../workspace-views/SmartCaptureToolbarButton';
import {
  pixelateCaptureImageBytes,
  redactScreenCapturePayloadAssets,
  ScreenCaptureBlockNode,
} from './extensions/ScreenCaptureBlockNode';
import {
  createLivingEditor,
  extractBlockContentMd,
  LivingEditor,
} from './index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------
// Minimal Stateful IDB Fake for DOM tests (same schema as IDB v2)
// ---------------------------------------------------------------------------

interface FakeStore {
  keyPath: string | null;
  indexes: Map<string, string>;
  records: Map<string, unknown>;
}

class DomFakeIndexedDB {
  private readonly dbs = new Map<string, { version: number; stores: Map<string, FakeStore> }>();
  private readonly handles: Array<{ onclose: (() => void) | null; close: () => void }> = [];

  closeAll(): void {
    for (const handle of this.handles) {
      handle.close();
      handle.onclose?.();
    }
    this.handles.length = 0;
  }

  open = (name: string, version = 1): IDBOpenDBRequest => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
    };
    queueMicrotask(() => {
      let state = this.dbs.get(name);
      const isNew = !state;
      if (!state) {
        state = { version: 0, stores: new Map() };
        this.dbs.set(name, state);
      }
      const db = this.makeDb(name, state);
      req['result'] = db;
      if (isNew || version > state.version) {
        state.version = version;
        (req['onupgradeneeded'] as (() => void) | null)?.();
      }
      (req['onsuccess'] as (() => void) | null)?.();
    });
    return req as unknown as IDBOpenDBRequest;
  };

  private makeDb(
    name: string,
    state: { version: number; stores: Map<string, FakeStore> },
  ): IDBDatabase {
    const objectStoreNames = {
      get length() {
        return state.stores.size;
      },
      contains: (storeName: string) => state.stores.has(storeName),
    };
    const createObjectStore = (storeName: string, opts?: IDBObjectStoreParameters) => {
      const store: FakeStore = {
        keyPath: typeof opts?.keyPath === 'string' ? opts.keyPath : null,
        indexes: new Map(),
        records: new Map(),
      };
      state.stores.set(storeName, store);
      return {
        createIndex: (idxName: string, keyPath: string) => {
          store.indexes.set(idxName, keyPath);
          return { name: idxName, keyPath };
        },
      };
    };
    const transaction = (names: string | Iterable<string>, mode: IDBTransactionMode = 'readonly') => {
      const storeNames = typeof names === 'string' ? [names] : [...names];
      let pending = 0;
      let finishScheduled = false;
      const tx: Record<string, unknown> = {
        mode,
        error: null,
        oncomplete: null as (() => void) | null,
        onabort: null as (() => void) | null,
      };
      const maybeFinish = () => {
        if (finishScheduled || pending > 0) return;
        finishScheduled = true;
        queueMicrotask(() => {
          if (pending > 0) {
            finishScheduled = false;
            return;
          }
          (tx['oncomplete'] as (() => void) | null)?.();
        });
      };
      const runReq = <T,>(fn: () => T): IDBRequest<T> => {
        const r: Record<string, unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
        pending += 1;
        queueMicrotask(() => {
          r['result'] = fn();
          (r['onsuccess'] as (() => void) | null)?.();
          pending -= 1;
          if (pending === 0) maybeFinish();
        });
        return r as unknown as IDBRequest<T>;
      };
      tx['objectStore'] = (storeName: string) => {
        if (!storeNames.includes(storeName)) {
          throw new DOMException(`Store ${storeName} not in transaction scope`, 'NotFoundError');
        }
        const store = state.stores.get(storeName)!;
        return {
          put: (value: unknown, explicitKey?: IDBValidKey) =>
            runReq(() => {
              const key = store.keyPath
                ? String((value as Record<string, unknown>)[store.keyPath])
                : String(explicitKey);
              store.records.set(key, value);
              return key;
            }),
          get: (key: IDBValidKey) => runReq(() => store.records.get(String(key))),
          getAll: () => runReq(() => [...store.records.values()]),
          delete: (key: IDBValidKey) =>
            runReq(() => {
              store.records.delete(String(key));
              return undefined;
            }),
          index: (indexName: string) => {
            const keyPath = store.indexes.get(indexName)!;
            const entries = (query?: IDBValidKey) =>
              [...store.records.entries()].filter(([, rec]) => {
                if (!rec || typeof rec !== 'object') return false;
                const val = (rec as Record<string, unknown>)[keyPath];
                return query === undefined ? val !== undefined && val !== null : val === query;
              });
            return {
              getAll: (query?: IDBValidKey) => runReq(() => entries(query).map(([, v]) => v)),
              getAllKeys: (query?: IDBValidKey) => runReq(() => entries(query).map(([k]) => k)),
            };
          },
        };
      };
      queueMicrotask(() => {
        if (pending === 0) maybeFinish();
      });
      return tx as unknown as IDBTransaction;
    };

    const handle = {
      name,
      get version() {
        return state.version;
      },
      objectStoreNames,
      createObjectStore,
      transaction,
      onclose: null as (() => void) | null,
      onversionchange: null as (() => void) | null,
      close() {},
    };
    this.handles.push(handle);
    return handle as unknown as IDBDatabase;
  }
}

function makeWebpBytes(fillByte: number, size = 48): Uint8Array {
  const bytes = new Uint8Array(Math.max(16, size));
  bytes.fill(fillByte);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  return bytes;
}

function makeThreeRevPayload(
  overrides: Partial<ScreenCaptureBlockPayload> = {},
): ScreenCaptureBlockPayload {
  return {
    schemaVersion: 1,
    entityId: 'ent_q2',
    artifactType: 'question_exercise',
    title: 'Question 2: Quadratic Roots',
    ocrSummary: 'Solve x^2 - 5x + 6 = 0 for student ID 99182.',
    anchorBlockId: 'blk_q2_prompt',
    utteranceTimestampMs: 92_000,
    revisions: [
      {
        revId: 'rev_1',
        state: 'prompt',
        capturedAtMs: 91_500,
        cropAssetRef: 'cap_crop_1',
        fullStageAssetRef: 'cap_full_1',
        stageBox2d: [50, 100, 950, 900],
        targetBox2d: [180, 160, 520, 820],
        dHash: '0123456789abcdef',
        clarityScore: 0.88,
        confidence: 0.93,
      },
      {
        revId: 'rev_2',
        state: 'solved_annotated',
        capturedAtMs: 120_000,
        cropAssetRef: 'cap_crop_2',
        fullStageAssetRef: 'cap_full_2',
        stageBox2d: [65, 115, 965, 915],
        targetBox2d: [185, 165, 525, 825],
        dHash: 'fedcba9876543210',
        clarityScore: 0.92,
        confidence: 0.95,
      },
      {
        revId: 'rev_3',
        state: 'corrected',
        capturedAtMs: 690_000,
        cropAssetRef: 'cap_crop_3',
        fullStageAssetRef: 'cap_full_3',
        stageBox2d: [0, 0, 300, 300],
        targetBox2d: [20, 20, 260, 260],
        dHash: '1122334455667788',
        clarityScore: 0.95,
        confidence: 0.96,
      },
    ],
    ...overrides,
  };
}

function makeBlock(overrides: Partial<NoteBlock> = {}): NoteBlock {
  return {
    id: 'blk_cap_1',
    lectureId: 'lec_1',
    sortKey: 'a1',
    type: 'code',
    contentMd: serializeScreenCapturePayload(makeThreeRevPayload()),
    codeLang: SCREEN_CAPTURE_CODE_LANG,
    calloutKind: null,
    audioStartMs: 92_000,
    audioEndMs: 92_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeAssetMeta(overrides: Partial<ScreenCaptureAssetMeta> = {}): ScreenCaptureAssetMeta {
  return {
    id: 'cap_crop_1',
    lectureId: 'lec_1',
    entityId: 'ent_q2',
    revId: 'rev_1',
    role: 'crop',
    mimeType: 'image/webp',
    width: 640,
    height: 360,
    byteLength: 48,
    createdAt: 1_000,
    syncedAt: null,
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeFakeIdb: DomFakeIndexedDB | null = null;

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
  activeFakeIdb?.closeAll();
  activeFakeIdb = null;
  document.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ScreenCaptureBlockNode DOM & TipTap integration', () => {
  it('round-trips screen_capture losslessly through TipTap without console warnings or visualBlock interference', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const payloadJson = serializeScreenCapturePayload(makeThreeRevPayload());
    const blocks: NoteBlock[] = [
      makeBlock({
        id: 'blk_q',
        sortKey: 'a0',
        type: 'paragraph',
        codeLang: null,
        contentMd: 'Question 2: solve the quadratic equation.',
      }),
      makeBlock({
        id: 'blk_cap',
        sortKey: 'a1',
        type: 'code',
        codeLang: SCREEN_CAPTURE_CODE_LANG,
        contentMd: payloadJson,
      }),
      makeBlock({
        id: 'blk_svg',
        sortKey: 'a2',
        type: 'code',
        codeLang: 'svg',
        contentMd: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20" /></svg>',
      }),
      makeBlock({
        id: 'blk_chart',
        sortKey: 'a3',
        type: 'code',
        codeLang: 'chart',
        contentMd: '{"chartType":"bar","labels":["A"],"series":[{"name":"S","values":[1]}]}',
      }),
      makeBlock({
        id: 'blk_ts',
        sortKey: 'a4',
        type: 'code',
        codeLang: 'typescript',
        contentMd: 'const root = 2;',
      }),
    ];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks,
      editable: false,
      onSeekAudio: vi.fn(),
    });

    expect(ScreenCaptureBlockNode.name).toBe('screenCaptureBlock');
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    const types = Array.from({ length: editor.state.doc.childCount }, (_, idx) =>
      editor.state.doc.child(idx).type.name,
    );
    expect(types).toEqual([
      'paragraph',
      'screenCaptureBlock',
      'visualBlock',
      'visualBlock',
      'codeBlock',
    ]);

    expect(extractBlockContentMd(editor.state.doc.child(1))).toEqual({
      type: 'code',
      contentMd: payloadJson,
      codeLang: SCREEN_CAPTURE_CODE_LANG,
    });
    expect(extractBlockContentMd(editor.state.doc.child(2)).codeLang).toBe('svg');
    expect(extractBlockContentMd(editor.state.doc.child(3)).codeLang).toBe('chart');
    expect(extractBlockContentMd(editor.state.doc.child(4)).codeLang).toBe('typescript');

    editor.destroy();
  });

  it('switches [Problem | Solved | Updated] tabs, seeks audio with 2s lead-in, and preserves exact URL.createObjectURL/revokeObjectURL symmetry', async () => {
    const fakeIdb = new DomFakeIndexedDB();
    activeFakeIdb = fakeIdb;
    vi.stubGlobal('indexedDB', { open: fakeIdb.open });

    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_1', revId: 'rev_1' }), makeWebpBytes(0x11));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_1', revId: 'rev_1', role: 'full_stage' }), makeWebpBytes(0x21));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_2', revId: 'rev_2' }), makeWebpBytes(0x12));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_2', revId: 'rev_2', role: 'full_stage' }), makeWebpBytes(0x22));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_3', revId: 'rev_3' }), makeWebpBytes(0x13));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_3', revId: 'rev_3', role: 'full_stage' }), makeWebpBytes(0x23));

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let urlSeq = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const next = `blob:keyleaf-test-${++urlSeq}`;
      createdUrls.push(next);
      return next;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revokedUrls.push(url);
    });

    const onSeekAudio = vi.fn();
    const blocks: NoteBlock[] = [
      makeBlock({
        id: 'blk_q2_prompt',
        sortKey: 'a0',
        type: 'paragraph',
        codeLang: null,
        contentMd: 'Question 2: find the roots.',
      }),
      makeBlock(),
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
          onSeekAudio={onSeekAudio}
        />,
      );
      await Promise.resolve();
    });
    await flushMicrotasks();

    const card = container.querySelector('[data-screen-capture-card="true"]')!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain('Question 2: Quadratic Roots');
    expect(card.textContent).toContain('Solve x^2 - 5x + 6 = 0');

    const tabs = Array.from(card.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(['Problem', 'Solved', 'Updated']);
    expect(tabs[2]!.getAttribute('aria-selected')).toBe('true');

    const initialImgSrc = card.querySelector<HTMLImageElement>('.vn-sc-image')?.getAttribute('src');
    expect(initialImgSrc).toBe('blob:keyleaf-test-1');

    // Switch to Problem tab -> revokes previous URL, loads rev_1 crop, seeks utteranceTimestampMs - 2000
    act(() => {
      tabs[0]!.click();
    });
    await flushMicrotasks();
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(revokedUrls).toContain('blob:keyleaf-test-1');
    expect(card.querySelector<HTMLImageElement>('.vn-sc-image')?.getAttribute('src')).toBe('blob:keyleaf-test-2');

    const tsChip = container.querySelector<HTMLButtonElement>('[data-block-id="blk_cap_1"] .vn-ts-chip')!;
    expect(tsChip.textContent?.trim()).toBe('01:32');
    act(() => {
      tsChip.click();
    });
    expect(onSeekAudio).toHaveBeenLastCalledWith('lec_1', 90_000);

    // Switch to Solved tab -> revokes blob 2, loads rev_2 crop, seeks 120_000 - 2000
    act(() => {
      tabs[1]!.click();
    });
    await flushMicrotasks();
    expect(revokedUrls).toContain('blob:keyleaf-test-2');
    expect(tsChip.textContent?.trim()).toBe('02:00');
    act(() => {
      tsChip.click();
    });
    expect(onSeekAudio).toHaveBeenLastCalledWith('lec_1', 118_000);

    // Open View full slide -> lazy-loads full_stage blob; Escape closes and revokes full-stage URL
    const fullBtn = card.querySelector<HTMLButtonElement>('button[aria-label="View full slide"]')!;
    act(() => {
      fullBtn.click();
    });
    await flushMicrotasks();
    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();
    const dialogImg = dialog!.querySelector<HTMLImageElement>('.vn-sc-lightbox-image');
    expect(dialogImg?.getAttribute('src')).toBe('blob:keyleaf-test-4');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushMicrotasks();
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    expect(revokedUrls).toContain('blob:keyleaf-test-4');

    // Simulate LRU eviction of rev_2 fullStageAssetRef -> View full slide falls back gracefully to crop
    await deleteScreenCaptureAsset('cap_full_2');
    act(() => {
      fullBtn.click();
    });
    await flushMicrotasks();
    const fallbackDialog = document.body.querySelector('[role="dialog"][aria-modal="true"]');
    expect(fallbackDialog).not.toBeNull();
    expect(fallbackDialog!.textContent).toContain('Full slide image was cleared to save space');
    expect(fallbackDialog!.querySelector<HTMLImageElement>('.vn-sc-lightbox-image')?.getAttribute('src')).toBe(
      'blob:keyleaf-test-3',
    );

    // Unmount and assert strict 1:1 URL revocation symmetry
    act(() => {
      root!.unmount();
      root = null;
    });
    expect(createdUrls.length).toBeGreaterThanOrEqual(4);
    expect(revokedUrls).toHaveLength(createdUrls.length);
    expect(new Set(revokedUrls)).toEqual(new Set(createdUrls));
  });

  it('irreversibly blurs crop, full-stage, and overlapping sibling revisions via Canvas, clears evicted fullStage, scrubs ocrSummary, and locks user_locked', async () => {
    const fakeIdb = new DomFakeIndexedDB();
    activeFakeIdb = fakeIdb;
    vi.stubGlobal('indexedDB', { open: fakeIdb.open });

    const origCrop1 = makeWebpBytes(0x11, 64);
    const origFull1 = makeWebpBytes(0x21, 96);
    const origCrop2 = makeWebpBytes(0x12, 64);
    // cap_full_2 intentionally NOT seeded -> simulates LRU eviction!
    const origCrop3 = makeWebpBytes(0x13, 64);
    const origFull3 = makeWebpBytes(0x23, 96);

    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_1', revId: 'rev_1' }), origCrop1);
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_1', revId: 'rev_1', role: 'full_stage' }), origFull1);
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_2', revId: 'rev_2' }), origCrop2);
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_3', revId: 'rev_3' }), origCrop3);
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_3', revId: 'rev_3', role: 'full_stage' }), origFull3);

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let urlSeq = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const next = `blob:keyleaf-blur-${++urlSeq}`;
      createdUrls.push(next);
      return next;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revokedUrls.push(url);
    });

    const drawCalls: Array<{ args: unknown[] }> = [];
    let blobSeq = 0;
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
      width: 640,
      height: 360,
      close: vi.fn(),
    })));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          imageSmoothingEnabled: true,
          fillStyle: '',
          save: vi.fn(),
          restore: vi.fn(),
          fillRect: vi.fn(),
          drawImage: vi.fn((...args: unknown[]) => {
            drawCalls.push({ args });
          }),
        }) as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb, type) => {
      const mutated = makeWebpBytes(0x90 + ++blobSeq, 72);
      cb(new Blob([mutated as Uint8Array<ArrayBuffer>], { type: type ?? 'image/webp' }));
    });

    const onEditBlock = vi.fn();
    const onLockBlock = vi.fn();
    const onDismissCapture = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={[makeBlock()]}
          pendingPatch={null}
          mode="live"
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
          onEditBlock={onEditBlock}
          onLockBlock={onLockBlock}
          onDismissCapture={onDismissCapture}
        />,
      );
      await Promise.resolve();
    });
    await flushMicrotasks();

    // Switch to Problem (rev_1: stageBox [50,100,950,900], overlaps rev_2 [65,115,965,915], NOT rev_3 [0,0,300,300])
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    act(() => {
      tabs[0]!.click();
    });
    await flushMicrotasks();

    const blurBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Blur capture"]')!;
    await act(async () => {
      blurBtn.click();
      await Promise.resolve();
    });
    await flushMicrotasks(12);

    expect(drawCalls.length).toBeGreaterThanOrEqual(6);
    expect(onLockBlock).toHaveBeenCalledWith('lec_1', 'blk_cap_1');
    expect(onEditBlock).toHaveBeenCalledTimes(1);

    const editCall = onEditBlock.mock.calls[0]![0] as {
      lectureId: string;
      blockId: string;
      type: string;
      contentMd: string;
      codeLang: string;
    };
    expect(editCall.lectureId).toBe('lec_1');
    expect(editCall.blockId).toBe('blk_cap_1');
    expect(editCall.type).toBe('code');
    expect(editCall.codeLang).toBe(SCREEN_CAPTURE_CODE_LANG);

    const parsedAfter = parseScreenCapturePayload(editCall.contentMd)!;
    expect(parsedAfter.redacted).toBe(true);
    expect(parsedAfter.title).toBe('Blurred screen capture');
    expect(parsedAfter.ocrSummary).toBe('');
    expect(editCall.contentMd).not.toContain('99182');
    expect(editCall.contentMd).not.toContain('Question 2: Quadratic Roots');
    // Evicted cap_full_2 was cleared gracefully instead of throwing
    expect(parsedAfter.revisions[0]!.fullStageAssetRef).toBe('cap_full_1');
    expect(parsedAfter.revisions[1]!.fullStageAssetRef).toBeUndefined();
    expect(parsedAfter.revisions[2]!.fullStageAssetRef).toBe('cap_full_3');

    // ALL revisions (including full-stage margins & non-overlapping sibling rev_3) were overwritten in IDB!
    const afterCrop1 = new Uint8Array((await getScreenCaptureAssetFile('cap_crop_1'))!.bytes);
    const afterFull1 = new Uint8Array((await getScreenCaptureAssetFile('cap_full_1'))!.bytes);
    const afterCrop2 = new Uint8Array((await getScreenCaptureAssetFile('cap_crop_2'))!.bytes);
    const afterCrop3 = new Uint8Array((await getScreenCaptureAssetFile('cap_crop_3'))!.bytes);
    const afterFull3 = new Uint8Array((await getScreenCaptureAssetFile('cap_full_3'))!.bytes);

    expect(afterCrop1).not.toEqual(origCrop1);
    expect(afterFull1).not.toEqual(origFull1);
    expect(afterCrop2).not.toEqual(origCrop2);
    expect(afterCrop3).not.toEqual(origCrop3);
    expect(afterFull3).not.toEqual(origFull3);

    // Block node locked, Blurred badge visible, title scrubbed, and OCR caption removed
    const blockEl = container.querySelector('[data-block-id="blk_cap_1"]')!;
    expect(blockEl.getAttribute('data-block-status')).toBe('user_locked');
    expect(blockEl.textContent).toContain('Blurred');
    expect(blockEl.textContent).toContain('Blurred screen capture');
    expect(blockEl.textContent).not.toContain('Question 2: Quadratic Roots');
    expect(blockEl.textContent).not.toContain('99182');

    // Undo callback reports blockId, dHash, entityId, and remaining assetRefs
    const undoBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Undo capture"]')!;
    act(() => {
      undoBtn.click();
    });
    expect(onDismissCapture).toHaveBeenCalledWith({
      lectureId: 'lec_1',
      blockId: 'blk_cap_1',
      dHash: '0123456789abcdef',
      entityId: 'ent_q2',
      assetRefs: ['cap_crop_1', 'cap_full_1', 'cap_crop_2', 'cap_crop_3', 'cap_full_3'],
    });

    act(() => {
      root!.unmount();
      root = null;
    });
    expect(revokedUrls).toHaveLength(createdUrls.length);
  });

  it('respects PrivateBlockIds blur masking and NotePrivacyControls preview copy', async () => {
    const fakeIdb = new DomFakeIndexedDB();
    activeFakeIdb = fakeIdb;
    vi.stubGlobal('indexedDB', { open: fakeIdb.open });
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_3', revId: 'rev_3' }), makeWebpBytes(0x33));

    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:keyleaf-priv-1');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const captureBlock = makeBlock();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <ToastProvider>
          <NotePrivacyControls lectureId="lec_1" blocks={[captureBlock]}>
            <LivingEditor
              lectureId="lec_1"
              revision={1}
              hydrateGeneration={1}
              blocks={[captureBlock]}
              pendingPatch={null}
              mode="live"
              theme="light"
              activePlaybackMs={null}
              highlightedBlockId={null}
              onSeekAudio={vi.fn()}
            />
          </NotePrivacyControls>
        </ToastProvider>,
      );
      await Promise.resolve();
    });
    await flushMicrotasks();

    // Open Private Notes panel and verify screen capture label (not "Code block")
    const privacyToggle = container.querySelector<HTMLButtonElement>('[data-private-note-controls] button')!;
    act(() => {
      privacyToggle.click();
    });
    expect(container.textContent).toContain('Screen capture: Question 2: Quadratic Roots');
    expect(container.textContent).not.toContain('Code block');

    // Mark block private -> masks image, hides View full slide & Blur, revokes blob URL
    const makePrivateBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Make private',
    )!;
    await act(async () => {
      makePrivateBtn.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('Private screen capture hidden');
    const cardEl = container.querySelector('[data-screen-capture-card="true"]')!;
    expect(cardEl.querySelector('.vn-sc-title')?.textContent).toBe('Private screen capture');
    expect(cardEl.textContent).not.toContain('Question 2: Quadratic Roots');
    expect(cardEl.getAttribute('data-screen-capture-entity')).toBeNull();
    expect(cardEl.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('button[aria-label="View full slide"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Blur capture"]')).toBeNull();
    expect(revokeSpy).toHaveBeenCalledWith('blob:keyleaf-priv-1');
  });

  it('redactScreenCapturePayloadAssets blurs full-stage [0,0,1,1] margins and pixelateCaptureImageBytes rejects decompression bombs > 4096px', async () => {
    const fakeIdb = new DomFakeIndexedDB();
    activeFakeIdb = fakeIdb;
    vi.stubGlobal('indexedDB', { open: fakeIdb.open });

    const origCrop1 = makeWebpBytes(0x41, 64);
    const origFull1 = makeWebpBytes(0x42, 96);
    const origCrop3 = makeWebpBytes(0x43, 64);
    const origFull3 = makeWebpBytes(0x44, 96);
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_1', revId: 'rev_1', width: 320, height: 180 }), origCrop1);
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_1', revId: 'rev_1', role: 'full_stage', width: 640, height: 360 }), origFull1);
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_3', revId: 'rev_3', width: 320, height: 180 }), origCrop3);
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_3', revId: 'rev_3', role: 'full_stage', width: 640, height: 360 }), origFull3);

    const fillRectCalls: Array<{ x: number; y: number; w: number; h: number }> = [];
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
      width: 640,
      height: 360,
      close: vi.fn(),
    })));
    let seq = 0;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      fillRect: (x: number, y: number, w: number, h: number) => fillRectCalls.push({ x, y, w, h }),
      imageSmoothingEnabled: true,
      fillStyle: '',
    }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      const next = makeWebpBytes(0xa0 + ++seq, 72);
      cb(new Blob([next.slice().buffer], { type: 'image/webp' }));
    });

    const payload = makeThreeRevPayload();
    const redacted = await redactScreenCapturePayloadAssets(payload, 0);
    expect(redacted.redacted).toBe(true);
    expect(redacted.title).toBe('Blurred screen capture');
    expect(redacted.ocrSummary).toBe('');
    // Every blurred rect covers full [0, 0, 640, 360] (never leaving full-stage margins unblurred!)
    expect(fillRectCalls.length).toBeGreaterThanOrEqual(4);
    for (const rect of fillRectCalls) {
      expect(rect).toEqual({ x: 0, y: 0, w: 640, h: 360 });
    }
    expect(new Uint8Array((await getScreenCaptureAssetFile('cap_crop_3'))!.bytes)).not.toEqual(origCrop3);
    expect(new Uint8Array((await getScreenCaptureAssetFile('cap_full_3'))!.bytes)).not.toEqual(origFull3);

    // Crafted VP8X 16383x16383 WebP bomb is rejected BEFORE createImageBitmap
    const bomb = new Uint8Array(30);
    bomb.set([0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
    bomb.set([0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0], 12);
    // width - 1 = 16382 (0x003ffe), height - 1 = 16382 (0x003ffe)
    bomb.set([0xfe, 0x3f, 0x00, 0xfe, 0x3f, 0x00], 24);
    await expect(
      pixelateCaptureImageBytes(bomb.buffer, 'image/webp', [0, 0, 1, 1], 320, 180),
    ).rejects.toThrow(/dimensions/i);
  });

  it('commits Blur with addToHistory:false so Ctrl+Z / editor.commands.undo() never restores unredacted metadata', async () => {
    const fakeIdb = new DomFakeIndexedDB();
    activeFakeIdb = fakeIdb;
    vi.stubGlobal('indexedDB', { open: fakeIdb.open });

    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_1', revId: 'rev_1' }), makeWebpBytes(0x31, 64));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_1', revId: 'rev_1', role: 'full_stage' }), makeWebpBytes(0x32, 96));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_2', revId: 'rev_2' }), makeWebpBytes(0x33, 64));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_2', revId: 'rev_2', role: 'full_stage' }), makeWebpBytes(0x34, 96));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_crop_3', revId: 'rev_3' }), makeWebpBytes(0x35, 64));
    await putScreenCaptureAsset(makeAssetMeta({ id: 'cap_full_3', revId: 'rev_3', role: 'full_stage' }), makeWebpBytes(0x36, 96));

    let urlSeq = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:keyleaf-undo-blur-${++urlSeq}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
      width: 640,
      height: 360,
      close: vi.fn(),
    })));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      fillRect: vi.fn(),
      imageSmoothingEnabled: true,
      fillStyle: '',
    }) as unknown as CanvasRenderingContext2D);
    let blobSeq = 0;
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb, type) => {
      const next = makeWebpBytes(0xb0 + ++blobSeq, 72);
      cb(new Blob([next.slice().buffer], { type: type ?? 'image/webp' }));
    });

    const onEditBlock = vi.fn();
    let mountedEditor: ReturnType<typeof createLivingEditor> | null = null;

    const siblingBlock: NoteBlock = {
      id: 'blk_para_1',
      lectureId: 'lec_1',
      sortKey: '0000V',
      type: 'paragraph',
      contentMd: 'Original sibling note',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 10_000,
      audioEndMs: 12_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1_710_000_000_000,
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={[siblingBlock, makeBlock()]}
          pendingPatch={null}
          mode="edit"
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
          onEditBlock={onEditBlock}
          onEditorReady={(ed) => {
            mountedEditor = ed;
          }}
        />,
      );
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(mountedEditor).not.toBeNull();

    // Perform a real user text edit on the sibling paragraph so ProseMirror history is non-empty
    await act(async () => {
      mountedEditor!.commands.insertContentAt(2, 'EDITED ');
      await Promise.resolve();
    });

    // Click Blur on the screenCaptureBlock
    const blurBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Blur capture"]')!;
    await act(async () => {
      blurBtn.click();
      await Promise.resolve();
    });
    await flushMicrotasks(12);

    const readCaptureNodeAttrs = () => {
      let attrs: Record<string, unknown> | null = null;
      mountedEditor!.state.doc.forEach((child) => {
        if (child.type.name === 'screenCaptureBlock' && child.attrs.blockId === 'blk_cap_1') {
          attrs = child.attrs as Record<string, unknown>;
        }
      });
      return attrs as { contentMd: string; status: string } | null;
    };

    const attrsAfterBlur = readCaptureNodeAttrs()!;
    expect(attrsAfterBlur.status).toBe('user_locked');
    expect(parseScreenCapturePayload(attrsAfterBlur.contentMd)).toMatchObject({
      redacted: true,
      title: 'Blurred screen capture',
      ocrSummary: '',
    });

    const editCallsAfterBlur = onEditBlock.mock.calls.length;

    // Invoke Ctrl+Z / undo twice: sibling paragraph reverts, screenCaptureBlock NEVER un-blurs!
    await act(async () => {
      mountedEditor!.commands.undo();
      mountedEditor!.commands.undo();
      await Promise.resolve();
    });
    await flushMicrotasks(6);

    const attrsAfterUndo = readCaptureNodeAttrs()!;
    expect(attrsAfterUndo.status).toBe('user_locked');
    const parsedAfterUndo = parseScreenCapturePayload(attrsAfterUndo.contentMd)!;
    expect(parsedAfterUndo.redacted).toBe(true);
    expect(parsedAfterUndo.title).toBe('Blurred screen capture');
    expect(parsedAfterUndo.ocrSummary).toBe('');
    expect(attrsAfterUndo.contentMd).not.toContain('Question 2: Quadratic Roots');
    expect(attrsAfterUndo.contentMd).not.toContain('99182');

    // Sibling paragraph edit DID undo normally
    expect(mountedEditor!.state.doc.child(0).textContent).toBe('Original sibling note');

    // Verify no subsequent onEditBlock call ever emitted unredacted screen_capture JSON
    for (const call of onEditBlock.mock.calls.slice(editCallsAfterBlur)) {
      const arg = call[0] as { blockId?: string; contentMd?: string };
      if (arg?.blockId === 'blk_cap_1') {
        expect(arg.contentMd).not.toContain('99182');
        expect(arg.contentMd).not.toContain('Question 2: Quadratic Roots');
      }
    }
  });
});

describe('SmartCaptureToolbarButton DOM, keyboard accessibility, and UX compliance', () => {
  it('renders monitor privacy copy, paused state, >= 44px controls, Alt+S shortcut, and zero banned jargon', async () => {
    const bannedRules = uxRulesJson.bannedJargon.map((entry) => ({
      term: entry.term,
      pattern: new RegExp(entry.source, entry.flags.replace(/g/g, '')),
    }));
    const emojiRe = new RegExp(
      uxRulesJson.bannedEmoji.source,
      uxRulesJson.bannedEmoji.flags.replace(/g/g, ''),
    );

    const onSnapNow = vi.fn(async () => true);
    const onTogglePause = vi.fn();

    const states: SmartCaptureStatusSnapshot[] = [
      {
        ...DEFAULT_SMART_CAPTURE_STATUS,
        available: true,
        mode: 'active',
        displaySurface: 'browser',
        capturedCount: 2,
      },
      {
        ...DEFAULT_SMART_CAPTURE_STATUS,
        available: true,
        mode: 'monitor_manual_only',
        displaySurface: 'monitor',
      },
      {
        ...DEFAULT_SMART_CAPTURE_STATUS,
        available: true,
        mode: 'paused',
        paused: true,
        displaySurface: 'window',
      },
      {
        ...DEFAULT_SMART_CAPTURE_STATUS,
        available: true,
        mode: 'paused',
        paused: false,
        displaySurface: 'browser',
        statusMessage: 'Paused during ad',
      },
      {
        ...DEFAULT_SMART_CAPTURE_STATUS,
        available: true,
        mode: 'paused',
        paused: false,
        displaySurface: 'browser',
        statusMessage: 'Waiting for shared presentation',
      },
      {
        ...DEFAULT_SMART_CAPTURE_STATUS,
        available: true,
        mode: 'circuit_open',
        displaySurface: 'browser',
      },
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    for (const status of states) {
      await act(async () => {
        root!.render(
          <SmartCaptureToolbarButton
            status={status}
            pipelineWired
            onSnapNow={onSnapNow}
            onTogglePause={onTogglePause}
          />,
        );
        await Promise.resolve();
      });

      const visibleText = container.textContent ?? '';
      expect(emojiRe.test(visibleText)).toBe(false);
      expect(visibleText).not.toContain('—');
      for (const rule of bannedRules) {
        expect(rule.pattern.test(visibleText), `Banned jargon "${rule.term}" in "${visibleText}"`).toBe(false);
      }

      const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
      expect(buttons.length).toBeGreaterThanOrEqual(1);
      for (const btn of buttons) {
        expect(btn.className).toContain('min-h-[44px]');
        expect(btn.className).toContain('min-w-[44px]');
        const aria = btn.getAttribute('aria-label') ?? '';
        for (const rule of bannedRules) {
          expect(rule.pattern.test(aria), `Banned jargon "${rule.term}" in aria-label "${aria}"`).toBe(false);
        }
      }

      if (status.displaySurface === 'monitor') {
        expect(visibleText).toContain('Full screen shared: use Snap Now to capture');
        // No auto-capture pause button on monitor manual-only surface
        expect(container.querySelector('button[aria-label*="auto-capture"]')).toBeNull();
      }
      if (status.paused) {
        expect(visibleText).toContain('Capture paused');
        expect(container.querySelector('button[aria-label="Resume auto-capture"]')).not.toBeNull();
      } else if (status.mode === 'paused') {
        expect(visibleText).toContain(status.statusMessage);
        // Auto-suppression (ad / non-presenting) hides the Resume toggle while keeping Snap Now >= 44px and enabled!
        expect(container.querySelector('button[aria-label*="auto-capture"]')).toBeNull();
        const autoSnap = container.querySelector<HTMLButtonElement>('button[aria-label="Snap Now"]')!;
        expect(autoSnap).not.toBeNull();
        expect(autoSnap.disabled).toBe(false);
        expect(autoSnap.className).toContain('min-h-[44px]');
        expect(autoSnap.className).toContain('min-w-[44px]');
      }
    }

    // Trigger Snap Now click
    const snapBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Snap Now"]')!;
    expect(snapBtn.getAttribute('aria-keyshortcuts')).toBe('Alt+S');
    await act(async () => {
      snapBtn.click();
      await Promise.resolve();
    });
    expect(onSnapNow).toHaveBeenCalledTimes(1);

    // Alt+S shortcut guard: works outside inputs, ignored inside text inputs
    expect(isSnapNowShortcut(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', altKey: true }))).toBe(true);
    const input = document.createElement('input');
    document.body.appendChild(input);
    const inputEvt = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', altKey: true });
    Object.defineProperty(inputEvt, 'target', { value: input });
    expect(isSnapNowShortcut(inputEvt)).toBe(false);
  });
});
