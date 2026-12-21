// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EditorAttachmentHandle,
  EditorProjectionSink,
} from '../bridge-client/projectionCore';
import type {
  ApplyPatchOpsPayload,
  NoteBlock,
} from '../bridge-client/types';
import { LivingEditor } from './LivingEditor';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function makeBlock(overrides: Partial<NoteBlock>): NoteBlock {
  return {
    id: 'b1',
    lectureId: 'lec_1',
    sortKey: 'a0',
    type: 'paragraph',
    contentMd: 'First block',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 1000,
    audioEndMs: 2000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('LivingEditor same-ID retract/insert race and attachEditor hydration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Element.prototype.animate = vi.fn(() => {
      const finished = Promise.resolve() as unknown as Promise<Animation>;
      return {
        cancel: vi.fn(),
        finish: vi.fn(),
        finished,
      } as unknown as Animation;
    });
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { top: 10, left: 10, width: 120, height: 18, right: 130, bottom: 28 } as DOMRect,
    ] as unknown as DOMRectList);
  });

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
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps same-ID block rendered without strike animation when retract(X) and insert(X) arrive in the same patch, and allows follow-up updates', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Intro' });
    const xOld = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Old X draft' });
    const b3 = makeBlock({ id: 'b3', sortKey: 'a2', contentMd: 'Outro' });
    const xNew = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Polished X v2', revision: 2 });
    const xV3 = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Polished X v3', revision: 3 });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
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

    await renderWith([b1, xOld, b3], null);

    await renderWith([b1, xNew, b3], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [
        { type: 'retract', blockId: 'b_x', reason: 'Rewrite' },
        { type: 'insert', afterBlockId: 'b1', block: xNew },
      ],
    });

    // No strike overlay should start when same-batch insert cancels the queued retract
    expect(container.querySelector('[data-block-id="b_x"] .vn-strike-layer')).toBeNull();
    expect(container.querySelector('[data-block-id="b_x"]')?.textContent).toContain('Polished X v2');

    // After full retract animation window elapses, b_x MUST still be rendered in ProseMirror
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['b1', 'b_x', 'b3']);
    expect(container.querySelector('[data-block-id="b_x"]')?.textContent).toContain('Polished X v2');

    // Subsequent update on b_x must NOT be dropped by stale replacedDeferredRef state
    await renderWith([b1, xV3, b3], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'update', block: xV3 }],
    });
    expect(container.querySelector('[data-block-id="b_x"]')?.textContent).toContain('Polished X v3');
  });

  it('aborts stale delayed retract deletion when insert(X) arrives mid-animation (Phase 1/2 and Phase 3 collapse)', async () => {
    for (const insertDelayMs of [200, 800]) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Anchor' });
      const xOld = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Retracting draft' });
      const b3 = makeBlock({ id: 'b3', sortKey: 'a2', contentMd: 'Tail' });
      const xRevived = makeBlock({
        id: 'b_x',
        sortKey: 'a1',
        contentMd: `Revived at ${insertDelayMs}ms`,
        revision: 3,
      });

      const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
        await act(async () => {
          root!.render(
            <LivingEditor
              lectureId="lec_1"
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

      await renderWith([b1, xOld, b3], null);

      // Patch 1 starts retract animation on b_x
      await renderWith([b1, b3], {
        lectureId: 'lec_1',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'b_x', reason: 'Temporary retract' }],
      });

      // Advance into retract animation (200ms = strike/hold, 800ms = active collapse)
      await act(async () => {
        vi.advanceTimersByTime(insertDelayMs);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-block-id="b_x"]')).not.toBeNull();

      // Patch 2 re-inserts b_x before the 1000ms retract timer fires
      await renderWith([b1, xRevived, b3], {
        lectureId: 'lec_1',
        revision: 3,
        mutations: [{ type: 'insert', afterBlockId: 'b1', block: xRevived }],
      });

      // Advance well past 1000ms so the earlier retract's onCommitDelete fires
      await act(async () => {
        vi.advanceTimersByTime(1500);
        await Promise.resolve();
      });

      expect(
        Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual(['b1', 'b_x', 'b3']);
      expect(container.querySelector('[data-block-id="b_x"]')?.textContent).toContain(
        `Revived at ${insertDelayMs}ms`,
      );
      expect(container.querySelector('[data-block-id="b_x"] .vn-strike-layer')).toBeNull();

      act(() => {
        root!.unmount();
      });
      root = null;
      container.remove();
      container = null;
    }
  });

  it('still deletes a block when retract(X) -> insert(X) -> retract(X) all arrive during the same retract animation window', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Anchor' });
    const xOld = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Initial X' });
    const xMid = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Mid X', revision: 3 });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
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

    await renderWith([b1, xOld], null);
    await renderWith([b1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'b_x' }],
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    await renderWith([b1, xMid], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: 'b1', block: xMid }],
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    await renderWith([b1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [{ type: 'retract', blockId: 'b_x' }],
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['b1']);
  });

  it('keeps live blocks intact without full ProseMirror reset when attachEditor.applyBlockDeltas is followed by a metadata-only hydrateGeneration bump, and still hydrates genuinely new blocks', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Block 1' });
    const b2 = makeBlock({ id: 'b2', sortKey: 'a1', contentMd: 'Live chunk 2', revision: 2 });
    const b3Remote = makeBlock({
      id: 'b3_remote',
      sortKey: 'a2',
      contentMd: 'Synced from another device',
      revision: 3,
    });

    let activeSink: EditorProjectionSink | null = null;
    const attachEditor = (sink: EditorProjectionSink): EditorAttachmentHandle => {
      activeSink = sink;
      return {
        notifyCompositionEnd: vi.fn(),
        detach: () => {
          if (activeSink === sink) activeSink = null;
        },
      };
    };

    const renderWith = async (hydrateGeneration: number, blocks: NoteBlock[]) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={blocks.length}
            hydrateGeneration={hydrateGeneration}
            blocks={blocks}
            attachEditor={attachEditor}
            mode="live"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith(1, [b1]);
    expect(activeSink).not.toBeNull();

    const body = container.querySelector<HTMLElement & { editor: Editor }>('.tiptap')!;
    const editor = body.editor;
    const dispatchSpy = vi.spyOn(editor.view, 'dispatch');

    // Deliver live delta via attachEditor.applyBlockDeltas, then React renders updated blocks at same generation
    await act(async () => {
      activeSink!.applyBlockDeltas({
        lectureId: 'lec_1',
        revision: 2,
        mutations: [{ type: 'insert', afterBlockId: 'b1', block: b2 }],
      });
      await Promise.resolve();
    });
    await renderWith(1, [b1, b2]);
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['b1', 'b2']);

    dispatchSpy.mockClear();
    const b2NodeBeforeReset = container.querySelector('[data-block-id="b2"]');

    // Metadata-only hydrateGeneration bump with identical blocks MUST NOT tear down or reset ProseMirror
    await renderWith(2, [b1, b2]);
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-block-id="b2"]')).toBe(b2NodeBeforeReset);
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['b1', 'b2']);

    // Real hydrateGeneration bump with genuinely new remote block MUST still hydrate cleanly
    await renderWith(3, [b1, b2, b3Remote]);
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['b1', 'b2', 'b3_remote']);
    expect(container.querySelector('[data-block-id="b3_remote"]')?.textContent).toContain(
      'Synced from another device',
    );
  });

  it('applies replace(X -> Y) synchronously instead of dropping it when DiffEngine is still retracting X after retract->insert', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Anchor' });
    const xOld = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Initial X' });
    const xMid = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Revived X', revision: 3 });
    const yNew = makeBlock({ id: 'b_y', sortKey: 'a1', contentMd: 'Replacement Y', revision: 4 });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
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

    await renderWith([b1, xOld], null);
    await renderWith([b1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'b_x' }],
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    await renderWith([b1, xMid], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: 'b1', block: xMid }],
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    await renderWith([b1, yNew], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [{ type: 'replace', retractedBlockId: 'b_x', replacement: yNew }],
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['b1', 'b_y']);
    expect(container.querySelector('[data-block-id="b_y"]')?.textContent).toContain('Replacement Y');
  });

  it('still deletes X when same-ID replace(X -> X) is cancelled by retract(X) mid-animation', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Anchor' });
    const xOld = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Old X' });
    const xRep = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Same-ID Replace X', revision: 2 });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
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

    await renderWith([b1, xOld], null);
    await renderWith([b1, xRep], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'b_x', replacement: xRep }],
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    await renderWith([b1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'retract', blockId: 'b_x' }],
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['b1']);
  });

  it('deletes X without leaving a zombie block on replace(X -> X) -> insert(X) -> retract(X) during both Phase 1/2 and Phase 3 collapse', async () => {
    for (const [insertDelayMs, retractStepMs] of [
      [200, 200],
      [800, 50],
    ] as const) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Anchor' });
      const xOld = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Old X' });
      const xRep = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Replace X', revision: 2 });
      const xRevived = makeBlock({ id: 'b_x', sortKey: 'a1', contentMd: 'Revived X', revision: 3 });

      const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
        await act(async () => {
          root!.render(
            <LivingEditor
              lectureId="lec_1"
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

      await renderWith([b1, xOld], null);
      await renderWith([b1, xRep], {
        lectureId: 'lec_1',
        revision: 2,
        mutations: [{ type: 'replace', retractedBlockId: 'b_x', replacement: xRep }],
      });
      await act(async () => {
        vi.advanceTimersByTime(insertDelayMs);
        await Promise.resolve();
      });
      await renderWith([b1, xRevived], {
        lectureId: 'lec_1',
        revision: 3,
        mutations: [{ type: 'insert', afterBlockId: 'b1', block: xRevived }],
      });
      await act(async () => {
        vi.advanceTimersByTime(retractStepMs);
        await Promise.resolve();
      });
      await renderWith([b1], {
        lectureId: 'lec_1',
        revision: 4,
        mutations: [{ type: 'retract', blockId: 'b_x' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(1500);
        await Promise.resolve();
      });

      expect(
        Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual(['b1']);

      act(() => {
        root!.unmount();
      });
      root = null;
      container.remove();
      container = null;
    }
  });
});
