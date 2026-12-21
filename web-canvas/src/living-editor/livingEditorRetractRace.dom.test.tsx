// @vitest-environment happy-dom
import type { Editor } from '@tiptap/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EditorAttachmentHandle,
  EditorProjectionSink,
} from '../bridge-client/projectionCore';
import type {
  ApplyPatchOpsPayload,
  BlockDelta,
  NoteBlock,
} from '../bridge-client/types';
import { LivingEditor } from './LivingEditor';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createRaceBlock(id: string, contentMd: string, extra: Partial<NoteBlock> = {}): NoteBlock {
  return {
    id,
    lectureId: 'lec_1',
    sortKey: 'a0',
    type: 'paragraph',
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs: 1000,
    audioEndMs: 2000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...extra,
  };
}

interface RaceMountOptions {
  mode?: 'live' | 'edit';
  hydrateGeneration?: number;
  omitHydrateGeneration?: boolean;
  withAttach?: boolean;
}

const activeCleanups: Array<() => void> = [];

async function mountRaceEditor(initialBlocks: NoteBlock[], opts: RaceMountOptions = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const reactRoot: Root = createRoot(host);
  let sink: EditorProjectionSink | null = null;
  let currentBlocks = initialBlocks;
  let currentMode: 'live' | 'edit' = opts.mode ?? 'live';
  let currentGen: number | undefined = opts.omitHydrateGeneration
    ? undefined
    : (opts.hydrateGeneration ?? 1);

  const attachEditor = opts.withAttach
    ? (incoming: EditorProjectionSink): EditorAttachmentHandle => {
        sink = incoming;
        return {
          notifyCompositionEnd: vi.fn(),
          detach: () => {
            if (sink === incoming) sink = null;
          },
        };
      }
    : undefined;

  const render = async (next?: {
    blocks?: NoteBlock[];
    patch?: ApplyPatchOpsPayload | null;
    hydrateGeneration?: number | undefined;
    mode?: 'live' | 'edit';
  }) => {
    if (next?.blocks !== undefined) currentBlocks = next.blocks;
    if (next && 'hydrateGeneration' in next) currentGen = next.hydrateGeneration;
    if (next?.mode !== undefined) currentMode = next.mode;
    const pendingPatch = next?.patch ?? null;
    const snapshotBlocks = currentBlocks;
    await act(async () => {
      reactRoot.render(
        <LivingEditor
          lectureId="lec_1"
          revision={pendingPatch?.revision ?? snapshotBlocks.length}
          hydrateGeneration={currentGen}
          blocks={snapshotBlocks}
          pendingPatch={pendingPatch}
          attachEditor={attachEditor}
          mode={currentMode}
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
          onPatchConsumed={
            pendingPatch
              ? () => {
                  void render({ blocks: snapshotBlocks, patch: null });
                }
              : undefined
          }
        />,
      );
      await Promise.resolve();
    });
  };

  let disposed = false;
  const unmount = () => {
    if (disposed) return;
    disposed = true;
    act(() => {
      reactRoot.unmount();
    });
    host.remove();
  };
  activeCleanups.push(unmount);

  await render({ blocks: initialBlocks, patch: null });

  return {
    host,
    render,
    unmount,
    getSink: () => sink,
    getEditor: () => (host.querySelector('.tiptap') as (HTMLElement & { editor: Editor }) | null)?.editor ?? null,
    applyPatch: (blocks: NoteBlock[], revision: number, mutations: BlockDelta[]) =>
      render({ blocks, patch: { lectureId: 'lec_1', revision, mutations } }),
    deliverAttached: async (revision: number, mutations: BlockDelta[]) => {
      await act(async () => {
        sink!.applyBlockDeltas({ lectureId: 'lec_1', revision, mutations });
        await Promise.resolve();
      });
    },
    advance: async (ms: number) => {
      await act(async () => {
        vi.advanceTimersByTime(ms);
        await Promise.resolve();
      });
    },
    blockIds: () =>
      Array.from(host.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    textOf: (id: string) => host.querySelector(`[data-block-id="${id}"]`)?.textContent ?? null,
    hasStrike: (id: string) => host.querySelector(`[data-block-id="${id}"] .vn-strike-layer`) !== null,
  };
}

describe('LivingEditor same-ID retract/insert race and attachEditor hydration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Element.prototype.animate = vi.fn(
      () =>
        ({
          cancel: vi.fn(),
          finish: vi.fn(),
          finished: Promise.resolve(),
        }) as unknown as Animation,
    );
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { top: 10, left: 10, width: 120, height: 18, right: 130, bottom: 28 } as DOMRect,
    ] as unknown as DOMRectList);
  });

  afterEach(() => {
    while (activeCleanups.length > 0) {
      activeCleanups.pop()?.();
    }
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps same-ID block rendered without strike animation when retract(X) and insert(X) arrive in the same patch, and allows follow-up updates', async () => {
    const b1 = createRaceBlock('b1', 'Intro', { sortKey: 'a0' });
    const xOld = createRaceBlock('b_x', 'Old X draft', { sortKey: 'a1' });
    const b3 = createRaceBlock('b3', 'Outro', { sortKey: 'a2' });
    const xNew = createRaceBlock('b_x', 'Polished X v2', { sortKey: 'a1', revision: 2 });
    const xV3 = createRaceBlock('b_x', 'Polished X v3', { sortKey: 'a1', revision: 3 });

    const h = await mountRaceEditor([b1, xOld, b3]);
    await h.applyPatch([b1, xNew, b3], 2, [
      { type: 'retract', blockId: 'b_x', reason: 'Rewrite' },
      { type: 'insert', afterBlockId: 'b1', block: xNew },
    ]);

    expect(h.hasStrike('b_x')).toBe(false);
    expect(h.textOf('b_x')).toContain('Polished X v2');

    await h.advance(1500);
    expect(h.blockIds()).toEqual(['b1', 'b_x', 'b3']);
    expect(h.textOf('b_x')).toContain('Polished X v2');

    await h.applyPatch([b1, xV3, b3], 3, [{ type: 'update', block: xV3 }]);
    expect(h.textOf('b_x')).toContain('Polished X v3');
  });

  it.each([200, 800])(
    'aborts stale delayed retract deletion when insert(X) arrives at %ims mid-animation',
    async (insertDelayMs) => {
      const b1 = createRaceBlock('b1', 'Anchor', { sortKey: 'a0' });
      const xOld = createRaceBlock('b_x', 'Retracting draft', { sortKey: 'a1' });
      const b3 = createRaceBlock('b3', 'Tail', { sortKey: 'a2' });
      const xRevived = createRaceBlock('b_x', `Revived at ${insertDelayMs}ms`, {
        sortKey: 'a1',
        revision: 3,
      });

      const h = await mountRaceEditor([b1, xOld, b3]);
      await h.applyPatch([b1, b3], 2, [{ type: 'retract', blockId: 'b_x', reason: 'Temporary' }]);
      await h.advance(insertDelayMs);
      expect(h.textOf('b_x')).not.toBeNull();

      await h.applyPatch([b1, xRevived, b3], 3, [
        { type: 'insert', afterBlockId: 'b1', block: xRevived },
      ]);
      await h.advance(1500);

      expect(h.blockIds()).toEqual(['b1', 'b_x', 'b3']);
      expect(h.textOf('b_x')).toContain(`Revived at ${insertDelayMs}ms`);
      expect(h.hasStrike('b_x')).toBe(false);
    },
  );

  it('still deletes a block when retract(X) -> insert(X) -> retract(X) arrive during the same animation window', async () => {
    const b1 = createRaceBlock('b1', 'Anchor', { sortKey: 'a0' });
    const xOld = createRaceBlock('b_x', 'Initial X', { sortKey: 'a1' });
    const xMid = createRaceBlock('b_x', 'Mid X', { sortKey: 'a1', revision: 3 });

    const h = await mountRaceEditor([b1, xOld]);
    await h.applyPatch([b1], 2, [{ type: 'retract', blockId: 'b_x' }]);
    await h.advance(200);
    await h.applyPatch([b1, xMid], 3, [{ type: 'insert', afterBlockId: 'b1', block: xMid }]);
    await h.advance(200);
    await h.applyPatch([b1], 4, [{ type: 'retract', blockId: 'b_x' }]);
    await h.advance(1500);

    expect(h.blockIds()).toEqual(['b1']);
  });

  it('keeps live blocks intact without full ProseMirror reset on metadata-only hydrateGeneration bump after attachEditor delta, and still hydrates new remote blocks', async () => {
    const b1 = createRaceBlock('b1', 'Block 1', { sortKey: 'a0' });
    const b2 = createRaceBlock('b2', 'Live chunk 2', { sortKey: 'a1', revision: 2 });
    const b3Remote = createRaceBlock('b3_remote', 'Synced from another device', {
      sortKey: 'a2',
      revision: 3,
    });

    const h = await mountRaceEditor([b1], { withAttach: true });
    expect(h.getSink()).not.toBeNull();
    const dispatchSpy = vi.spyOn(h.getEditor()!.view, 'dispatch');

    await h.deliverAttached(2, [{ type: 'insert', afterBlockId: 'b1', block: b2 }]);
    await h.render({ blocks: [b1, b2], hydrateGeneration: 1 });
    expect(h.blockIds()).toEqual(['b1', 'b2']);

    dispatchSpy.mockClear();
    const b2NodeBefore = h.host.querySelector('[data-block-id="b2"]');

    await h.render({ blocks: [b1, b2], hydrateGeneration: 2 });
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(h.host.querySelector('[data-block-id="b2"]')).toBe(b2NodeBefore);

    await h.render({ blocks: [b1, b2, b3Remote], hydrateGeneration: 3 });
    expect(h.blockIds()).toEqual(['b1', 'b2', 'b3_remote']);
    expect(h.textOf('b3_remote')).toContain('Synced from another device');
  });

  it('applies replace(X -> Y) synchronously instead of dropping it when DiffEngine is still retracting X after retract->insert', async () => {
    const b1 = createRaceBlock('b1', 'Anchor', { sortKey: 'a0' });
    const xOld = createRaceBlock('b_x', 'Initial X', { sortKey: 'a1' });
    const xMid = createRaceBlock('b_x', 'Revived X', { sortKey: 'a1', revision: 3 });
    const yNew = createRaceBlock('b_y', 'Replacement Y', { sortKey: 'a1', revision: 4 });

    const h = await mountRaceEditor([b1, xOld]);
    await h.applyPatch([b1], 2, [{ type: 'retract', blockId: 'b_x' }]);
    await h.advance(200);
    await h.applyPatch([b1, xMid], 3, [{ type: 'insert', afterBlockId: 'b1', block: xMid }]);
    await h.advance(200);
    await h.applyPatch([b1, yNew], 4, [
      { type: 'replace', retractedBlockId: 'b_x', replacement: yNew },
    ]);
    await h.advance(1500);

    expect(h.blockIds()).toEqual(['b1', 'b_y']);
    expect(h.textOf('b_y')).toContain('Replacement Y');
  });

  it('still deletes X when same-ID replace(X -> X) is cancelled by retract(X) mid-animation', async () => {
    const b1 = createRaceBlock('b1', 'Anchor', { sortKey: 'a0' });
    const xOld = createRaceBlock('b_x', 'Old X', { sortKey: 'a1' });
    const xRep = createRaceBlock('b_x', 'Same-ID Replace X', { sortKey: 'a1', revision: 2 });

    const h = await mountRaceEditor([b1, xOld]);
    await h.applyPatch([b1, xRep], 2, [
      { type: 'replace', retractedBlockId: 'b_x', replacement: xRep },
    ]);
    await h.advance(200);
    await h.applyPatch([b1], 3, [{ type: 'retract', blockId: 'b_x' }]);
    await h.advance(1500);

    expect(h.blockIds()).toEqual(['b1']);
  });

  it.each([
    [200, 200],
    [800, 50],
  ] as const)(
    'deletes X without leaving a zombie block on replace(X -> X) -> insert(X) -> retract(X) (%ims / %ims)',
    async (insertDelayMs, retractStepMs) => {
      const b1 = createRaceBlock('b1', 'Anchor', { sortKey: 'a0' });
      const xOld = createRaceBlock('b_x', 'Old X', { sortKey: 'a1' });
      const xRep = createRaceBlock('b_x', 'Replace X', { sortKey: 'a1', revision: 2 });
      const xRevived = createRaceBlock('b_x', 'Revived X', { sortKey: 'a1', revision: 3 });

      const h = await mountRaceEditor([b1, xOld]);
      await h.applyPatch([b1, xRep], 2, [
        { type: 'replace', retractedBlockId: 'b_x', replacement: xRep },
      ]);
      await h.advance(insertDelayMs);
      await h.applyPatch([b1, xRevived], 3, [
        { type: 'insert', afterBlockId: 'b1', block: xRevived },
      ]);
      await h.advance(retractStepMs);
      await h.applyPatch([b1], 4, [{ type: 'retract', blockId: 'b_x' }]);
      await h.advance(1500);

      expect(h.blockIds()).toEqual(['b1']);
    },
  );

  it('ignores stale retract(X) and stale update(X) while animated replace(X -> Y) is in flight so Y always completes insertion', async () => {
    for (const staleDelta of [
      { type: 'retract', blockId: 'b_x', reason: 'stale' } as BlockDelta,
      {
        type: 'update',
        block: createRaceBlock('b_x', 'Stale X update', { sortKey: 'a1', revision: 3 }),
      } as BlockDelta,
    ]) {
      const b1 = createRaceBlock('b1', 'Anchor', { sortKey: 'a0' });
      const xOld = createRaceBlock('b_x', 'Original X', { sortKey: 'a1' });
      const yNew = createRaceBlock('b_y', 'Polished Y', { sortKey: 'a1', revision: 2 });

      const h = await mountRaceEditor([b1, xOld]);
      await h.applyPatch([b1, yNew], 2, [
        { type: 'replace', retractedBlockId: 'b_x', replacement: yNew },
      ]);
      await h.advance(200);
      await h.applyPatch([b1, yNew], 3, [staleDelta]);
      await h.advance(1500);

      expect(h.blockIds()).toEqual(['b1', 'b_y']);
      expect(h.textOf('b_y')).toContain('Polished Y');
      h.unmount();
    }
  });

  it('does not poison blocksSignatureRef when attachEditor deltas are deferred during IME composition and still hydrates on subsequent bump', async () => {
    const b1 = createRaceBlock('b1', 'Initial prose', { sortKey: 'a0', revision: 1 });
    const b1Updated = createRaceBlock('b1', 'Polished after composition', {
      sortKey: 'a0',
      revision: 2,
    });

    const h = await mountRaceEditor([b1], { withAttach: true, mode: 'edit' });
    const editor = h.getEditor()!;

    // Start IME composition on b1 so incoming delta is deferred instead of mutating ProseMirror
    await act(async () => {
      editor.commands.setTextSelection(2);
      editor.view.dom.dispatchEvent(new Event('compositionstart'));
      await Promise.resolve();
    });

    await h.deliverAttached(2, [{ type: 'update', block: b1Updated }]);
    // React renders updated blocks at the same generation while composition is active
    await h.render({ blocks: [b1Updated], hydrateGeneration: 1 });
    expect(h.textOf('b1')).toContain('Initial prose');

    // End composition, switch back to live, and bump hydrateGeneration with the same blocks:
    // ProseMirror MUST NOT skip hydration!
    await act(async () => {
      editor.view.dom.dispatchEvent(new Event('compositionend'));
      await Promise.resolve();
    });
    await h.advance(50);
    await h.render({ blocks: [b1Updated], hydrateGeneration: 2, mode: 'live' });

    expect(h.textOf('b1')).toContain('Polished after composition');
  });

  it('still hydrates external blocks prop changes when hydrateGeneration is undefined after an attachEditor delta', async () => {
    const b1 = createRaceBlock('b1', 'Block 1', { sortKey: 'a0', revision: 1 });
    const b2 = createRaceBlock('b2', 'Attached live block', { sortKey: 'a1', revision: 2 });
    const b3Ext = createRaceBlock('b3_ext', 'External synced block', { sortKey: 'a2', revision: 3 });

    const h = await mountRaceEditor([b1], { withAttach: true, omitHydrateGeneration: true });
    await h.deliverAttached(2, [{ type: 'insert', afterBlockId: 'b1', block: b2 }]);
    // External blocks prop arrives containing BOTH b2 and an extra b3_ext not delivered via attachEditor
    await h.render({ blocks: [b1, b2, b3Ext] });

    expect(h.blockIds()).toEqual(['b1', 'b2', 'b3_ext']);
    expect(h.textOf('b3_ext')).toContain('External synced block');
  });
});
