// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { AllSelection } from '@tiptap/pm/state';
import { act, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserLiveHostLink,
  createHostRuntime,
  HostRuntimeProvider,
  NotebookStore,
} from '../bridge-client';
import type { ApplyPatchOpsPayload, NoteBlock } from '../bridge-client/types';
import { I18nProvider } from '../i18n';
import { escapeMarkdownText } from '../shared/markdownText';
import { parseMarkdownTable } from '../shared/noteFormatting';
import { ToastProvider } from '../ui-primitives';
import { WorkspaceShell } from '../workspace-views/WorkspaceShell';
import {
  LivingEditor,
  commitSlashMenuInsertion,
  resolveSlashMenuContext,
} from './LivingEditor';
import { createLivingEditor } from './createLivingEditor';
import { BlockEditSyncController } from './sync/useBlockEditSync';
import { insertBlockIntoEditor } from './sync/blockMapper';
import { convertTopLevelBlockType } from './sync/blockTypeConvert';
import {
  deleteBlockFromEditor,
  extractBlockContentMd,
  parseInlineMarkdown,
  updateBlockInEditor,
  type EditorMode,
  type LivingEditorProps,
} from './index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

/**
 * The "Jump to live" chip stays mounted for its slide-in animation; while the
 * editor is pinned it must be inert (hidden from AT, unfocusable, non-clickable).
 */
function expectJumpToLiveHidden(host: HTMLElement): void {
  const jumpBtn = Array.from(host.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('Jump to live'),
  );
  expect(jumpBtn).toBeDefined();
  expect(jumpBtn!.tabIndex).toBe(-1);
  expect(jumpBtn!.closest('[aria-hidden="true"]')).not.toBeNull();
}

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

function renderCaptureEditor(
  mode: EditorMode,
  _isCapturing: boolean,
  hydrateGeneration: number,
  blocks: NoteBlock[],
  onEditBlock: NonNullable<LivingEditorProps['onEditBlock']>,
  onLockBlock: NonNullable<LivingEditorProps['onLockBlock']>,
  pendingPatch: ApplyPatchOpsPayload | null = null,
) {
  act(() => {
    root!.render(
      <LivingEditor
        lectureId="lec_1"
        revision={hydrateGeneration}
        hydrateGeneration={hydrateGeneration}
        blocks={blocks}
        pendingPatch={pendingPatch}
        mode={mode}
        theme="light"
        activePlaybackMs={null}
        highlightedBlockId={null}
        onSeekAudio={vi.fn()}
        onEditBlock={onEditBlock}
        onLockBlock={onLockBlock}
      />,
    );
  });
}

function mountCaptureEditor(blocks: NoteBlock[], mode: EditorMode = 'live') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onEditBlock = vi.fn<NonNullable<LivingEditorProps['onEditBlock']>>();
  const onLockBlock = vi.fn<NonNullable<LivingEditorProps['onLockBlock']>>();
  const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
  renderCaptureEditor(mode, true, 1, blocks, onEditBlock, onLockBlock);
  return {
    editor: setEditableSpy.mock.instances[0] as Editor,
    onEditBlock,
    onLockBlock,
  };
}

async function startCaptureComposition(editor: Editor) {
  const view = editor.view;
  Object.defineProperty(view, 'composing', { configurable: true, value: true });
  view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  await act(async () => {
    view.dispatch(editor.state.tr.insertText(' Viet', 9));
    await Promise.resolve();
  });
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('LivingEditor diff preservation, replace positioning, composing guard, and NodeView a11y', () => {
  it('uses the current block type and language when a NodeView omits edit metadata', () => {
    const block = makeBlock({
      id: 'nodeview-edit-fallback',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int original = 1;',
    });
    const onEditBlock = vi.fn();
    const editor = createLivingEditor({
      element: document.createElement('div'),
      blocks: [block],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    const controller = new BlockEditSyncController({
      getLectureId: () => 'lec_1',
      getHydratedLectureId: () => 'lec_1',
      getMode: () => 'edit',
      getOnEditBlock: () => onEditBlock,
    });

    controller.handleNodeViewEdit(editor, {
      blockId: block.id,
      contentMd: 'int updated = 2;',
    });

    expect(onEditBlock).toHaveBeenCalledWith({
      lectureId: 'lec_1',
      blockId: block.id,
      type: 'code',
      contentMd: 'int updated = 2;',
      codeLang: 'cpp',
    });
    editor.destroy();
  });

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

  it('dismisses the slash menu and sends insertions through the notebook callback', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onCreateBlock = vi.fn();
    const renderEditor = (mode: 'edit' | 'live' = 'edit', lectureId = 'lec_1') => act(() => root!.render(
      <LivingEditor
        lectureId={lectureId}
        revision={1}
        blocks={[makeBlock({ contentMd: '' })]}
        mode={mode}
        theme="light"
        activePlaybackMs={null}
        highlightedBlockId={null}
        onSeekAudio={vi.fn()}
        onCreateBlock={onCreateBlock}
      />,
    ));
    renderEditor();
    const editorBody = container.querySelector('.tiptap')!;
    const openMenu = () => act(() => {
      editorBody.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    });
    act(() => {
      editorBody.dispatchEvent(new KeyboardEvent('keydown', { key: '/', ctrlKey: true, bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    openMenu();
    act(() => window.dispatchEvent(new Event('blur')));
    expect(container.querySelector('[role="menu"]')).toBeNull();
    openMenu();
    const heading = container.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    act(() => {
      heading.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    });
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => heading.dispatchEvent(mouseDown));
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    act(() => heading.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(container.querySelector('[role="menu"]')).toBeNull();
    openMenu();
    act(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(container.querySelector('[role="menu"]')).toBeNull();

    openMenu();
    const slashMenu = container.querySelector<HTMLElement>('[role="menu"]')!;
    const lastMenuItem = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].at(-1)!;
    act(() => {
      slashMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(lastMenuItem.tabIndex).toBe(0);
    act(() => lastMenuItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })));
    expect(container.querySelector('[role="menu"]')).toBeNull();

    const chooseMenuItem = (label: string) => {
      const item = [...container!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((button) => button.textContent === label)!;
      act(() => item.click());
    };
    openMenu();
    chooseMenuItem('Formula');
    expect(onCreateBlock.mock.lastCall?.[0]).toMatchObject({ type: 'math', contentMd: 'E = mc^2' });

    openMenu();
    chooseMenuItem('Table');
    const tableMarkdown = onCreateBlock.mock.lastCall?.[0].contentMd ?? '';
    expect(parseMarkdownTable(tableMarkdown)).not.toBeNull();

    openMenu();
    chooseMenuItem('Chart');
    const chart = JSON.parse(onCreateBlock.mock.lastCall?.[0].contentMd ?? '{}') as {
      labels?: unknown[];
      series?: Array<{ values?: unknown[] }>;
    };
    expect(chart.labels).toEqual(['A', 'B']);
    expect(chart.series?.[0]?.values).toEqual([1, 2]);

    openMenu();
    const task = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((button) => button.textContent === 'Task')!;
    act(() => task.click());
    expect(onCreateBlock).toHaveBeenCalledWith({
      lectureId: 'lec_1',
      afterBlockId: 'b1',
      type: 'paragraph',
      contentMd: '- [ ] Task - Owner: [name] - Due: [date]',
    }, 'b1');
    expect(container.querySelector('[role="menu"]')).toBeNull();

    openMenu();
    renderEditor('live');
    expect(container.querySelector('[role="menu"]')).toBeNull();
    renderEditor('edit', 'lec_2');
    openMenu();
    renderEditor('edit', 'lec_3');
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it('identifies a split blank paragraph with a copied ID as a slash trigger', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [makeBlock({ id: 'task-block', contentMd: '- [ ] Existing task' })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.commands.splitBlock();

    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).attrs.blockId).toBe('task-block');
    expect(editor.state.doc.child(1).attrs.blockId).toBe('task-block');
    const context = resolveSlashMenuContext(editor.state.doc, editor.state.selection.from);
    expect(context.afterBlockId).toBe('task-block');
    expect(context.emptyTriggerPos).not.toBeNull();

    editor.destroy();
    host.remove();
  });

  it('reuses a persisted empty continuation at the end when slash is opened again', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const atom = makeBlock({ id: 'formula', type: 'math', contentMd: 'E = mc^2' });
    const continuation = makeBlock({
      id: 'continuation', sortKey: 'a1', contentMd: '', revision: 2,
    });
    const editor = createLivingEditor({
      element: host,
      blocks: [atom, continuation],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    const context = resolveSlashMenuContext(editor.state.doc, editor.state.selection.from);
    const insert = vi.fn();

    expect(context.atEnd).toBe(true);
    expect(context.replaceBlockId).toBe(continuation.id);
    commitSlashMenuInsertion(editor, context, insert);
    expect(insert).toHaveBeenCalledWith(continuation.id, continuation.id);
    expect(editor.state.doc.childCount).toBe(2);

    editor.destroy();
    host.remove();
  });

  it('keeps consecutive slash insertions in order after Enter-created trigger paragraphs', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [makeBlock({ id: 'task-block', contentMd: '- [ ] Existing task' })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    const insertedAfter: Array<string | null> = [];

    const splitAndInsert = (id: string, contentMd: string) => {
      const lastBlockId = String(editor.state.doc.lastChild?.attrs.blockId);
      const end = editor.state.doc.content.size - 1;
      editor.commands.setTextSelection(end);
      editor.commands.splitBlock();
      const context = resolveSlashMenuContext(editor.state.doc, editor.state.selection.from);
      expect(context.afterBlockId).toBe(lastBlockId);
      commitSlashMenuInsertion(editor, context, (afterBlockId) => {
        insertedAfter.push(afterBlockId);
        insertBlockIntoEditor(
          editor,
          makeBlock({ id, sortKey: `a${insertedAfter.length}`, contentMd }),
          afterBlockId,
        );
      });
    };

    splitAndInsert('inserted-one', 'First inserted block');
    splitAndInsert('inserted-two', 'Second inserted block');

    const blockIds = editor.state.doc.content.content.map((block) => block.attrs.blockId);
    expect(insertedAfter).toEqual(['task-block', 'inserted-one']);
    expect(blockIds).toEqual(['task-block', 'inserted-one', 'inserted-two']);
    editor.destroy();
    host.remove();
  });

  it('places slash insertions after every transient piece of a split saved block', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [
        makeBlock({ id: 'split-block', contentMd: 'abcdef' }),
        makeBlock({ id: 'following-block', sortKey: 'a1', contentMd: 'Following' }),
      ],
      editable: true,
      onSeekAudio: vi.fn(),
    });

    editor.commands.setTextSelection(4);
    editor.commands.splitBlock();
    expect(editor.state.doc.child(0).textContent).toBe('abc');
    expect(editor.state.doc.child(1).textContent).toBe('def');
    expect(editor.state.doc.child(0).attrs.blockId).toBe('split-block');
    expect(editor.state.doc.child(1).attrs.blockId).toBe('split-block');

    const suffixEnd = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize - 1;
    editor.commands.setTextSelection(suffixEnd);
    editor.commands.splitBlock();
    const context = resolveSlashMenuContext(editor.state.doc, editor.state.selection.from);
    expect(context.afterBlockId).toBe('split-block');
    expect(context.emptyTriggerPos).not.toBeNull();

    commitSlashMenuInsertion(editor, context, (afterBlockId) => {
      insertBlockIntoEditor(
        editor,
        makeBlock({ id: 'inserted-after-split', sortKey: 'a0', contentMd: 'Inserted' }),
        afterBlockId,
      );
    });

    const blocks = editor.state.doc.content.content;
    expect(blocks.map((block) => block.attrs.blockId)).toEqual([
      'split-block',
      'split-block',
      'inserted-after-split',
      'following-block',
    ]);
    expect(blocks[0]?.textContent).toBe('abc');
    expect(blocks[1]?.textContent).toBe('def');
    editor.destroy();
    host.remove();
  });

  it('anchors a non-adjacent split copy after the nearest saved predecessor and removes only its blank trigger', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [
        makeBlock({ id: 'task-block', contentMd: '- [ ] Existing task' }),
        makeBlock({ id: 'heading-block', sortKey: 'a1', type: 'h2', contentMd: 'Heading' }),
      ],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    const doc = editor.state.doc;
    const transientBlank = doc.child(0).type.create(doc.child(0).attrs);
    editor.view.dispatch(editor.state.tr.insert(doc.content.size, transientBlank));
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);

    const context = resolveSlashMenuContext(editor.state.doc, editor.state.selection.from);
    expect(context.afterBlockId).toBe('heading-block');
    expect(context.emptyTriggerPos).not.toBeNull();
    commitSlashMenuInsertion(editor, context, (afterBlockId) => {
      insertBlockIntoEditor(
        editor,
        makeBlock({ id: 'formula-block', sortKey: 'a2', type: 'math', contentMd: 'x = 1' }),
        afterBlockId,
      );
    });

    expect(editor.state.doc.content.content.map((block) => block.attrs.blockId)).toEqual([
      'task-block', 'heading-block', 'formula-block',
    ]);
    expect(editor.state.doc.child(0).textContent).toContain('Existing task');
    expect(editor.state.doc.child(1).textContent).toBe('Heading');
    editor.destroy();
    host.remove();
  });

  it('uses the sole saved empty paragraph as the replacement target', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = createLivingEditor({
      element: host,
      blocks: [makeBlock({ id: 'persisted-empty', contentMd: '' })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    const context = resolveSlashMenuContext(editor.state.doc, editor.state.selection.from);
    expect(editor.state.doc.child(0).attrs.blockId).toBe('persisted-empty');
    expect(context.afterBlockId).toBe('persisted-empty');
    expect(context.emptyTriggerPos).toBeNull();
    const insert = vi.fn();
    commitSlashMenuInsertion(editor, context, insert);
    expect(insert).toHaveBeenCalledWith('persisted-empty', 'persisted-empty');

    editor.commands.insertContent('Text added after opening the menu');
    commitSlashMenuInsertion(editor, context, insert);
    expect(insert).toHaveBeenLastCalledWith('persisted-empty', undefined);

    editor.destroy();
    host.remove();
  });

  it('selects the newly saved block after an acknowledged slash insertion is projected', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const first = makeBlock({ id: 'task', contentMd: '- [ ] Task', status: 'user_locked' });
    const heading = makeBlock({
      id: 'heading', sortKey: 'a1', type: 'h2', contentMd: 'Heading', revision: 2, status: 'user_locked',
    });
    const onCreateBlock = vi.fn().mockResolvedValue({ frame: 'intent_res', intentId: 'created', ok: true, data: { revision: 2 } });
    const view = (pendingPatch?: ApplyPatchOpsPayload) => <LivingEditor
      lectureId={first.lectureId}
      revision={pendingPatch?.revision ?? 1}
      blocks={pendingPatch ? [first, heading] : [first]}
      pendingPatch={pendingPatch}
      mode="edit"
      theme="light"
      activePlaybackMs={null}
      highlightedBlockId={null}
      onSeekAudio={vi.fn()}
      onCreateBlock={onCreateBlock}
    />;
    act(() => root!.render(view()));
    const body = container.querySelector<HTMLElement & { editor: Editor }>('.tiptap')!;
    const editor = body.editor;
    vi.spyOn(editor.view, 'hasFocus').mockReturnValue(true);
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.commands.splitBlock();
      body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    });
    await act(async () => container!.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
    expect(onCreateBlock).toHaveBeenCalledWith(expect.objectContaining({ afterBlockId: 'task' }));
    expect(editor.state.doc.lastChild?.attrs.blockId).toBe('task');

    await act(async () => root!.render(view({
      lectureId: first.lectureId,
      revision: 2,
      mutations: [{ type: 'insert', afterBlockId: 'task', block: heading }],
    })));
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.selection.$from.parent.attrs.blockId).toBe('heading');
    expect(editor.state.selection.$from.parentOffset).toBe('Heading'.length);
  });

  it.each([
    { label: 'Formula', type: 'math' as const, contentMd: 'E = mc^2', codeLang: null },
    { label: 'Code', type: 'code' as const, contentMd: '', codeLang: 'plaintext' },
    {
      label: 'Chart', type: 'code' as const,
      contentMd: '{"chartType":"bar","labels":["A"],"series":[{"name":"Series 1","values":[1]}]}',
      codeLang: 'chart',
    },
    {
      label: 'Table', type: 'paragraph' as const,
      contentMd: '| Column | Column |\n| --- | --- |\n|  |  |', codeLang: null,
    },
  ])('opens the saved $label editor after slash insertion', async ({ label, type, contentMd, codeLang }) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const prior = makeBlock({ id: 'prior-block', contentMd: 'Existing text' });
    const saved = makeBlock({
      id: 'created-atom',
      sortKey: 'a1',
      type,
      contentMd,
      codeLang,
      revision: 2,
    });
    const continuation = makeBlock({
      id: 'created-continuation', sortKey: 'a2', contentMd: '', revision: 3,
    });
    const onCreateBlock = vi.fn()
      .mockResolvedValueOnce({
        frame: 'intent_res', intentId: 'created', ok: true,
        data: { revision: saved.revision },
      })
      .mockResolvedValueOnce({
        frame: 'intent_res', intentId: 'continuation', ok: true,
        data: { blockId: continuation.id, revision: continuation.revision },
      });
    const onEditBlock = vi.fn();
    const atomPatch: ApplyPatchOpsPayload = {
      lectureId: prior.lectureId,
      revision: 2,
      mutations: [{ type: 'insert', afterBlockId: prior.id, block: saved }],
    };
    const continuationPatch: ApplyPatchOpsPayload = {
      lectureId: prior.lectureId,
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: saved.id, block: continuation }],
    };
    const view = (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null = null) => <LivingEditor
      lectureId={prior.lectureId}
      revision={pendingPatch?.revision ?? 1}
      blocks={blocks}
      pendingPatch={pendingPatch}
      mode="edit"
      theme="light"
      activePlaybackMs={null}
      highlightedBlockId={null}
      onSeekAudio={vi.fn()}
      onCreateBlock={onCreateBlock}
      onEditBlock={onEditBlock}
    />;
    act(() => root!.render(view([prior])));
    const body = container.querySelector<HTMLElement & { editor: Editor }>('.tiptap')!;
    const editor = body.editor;
    vi.spyOn(editor.view, 'hasFocus').mockReturnValue(true);
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.commands.splitBlock();
      body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    });
    const item = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((button) => button.textContent === label)!;
    await act(async () => item.click());
    expect(onCreateBlock).toHaveBeenCalled();
    expect(onCreateBlock).toHaveBeenCalledTimes(1);
    await act(async () => root!.render(view([prior, saved], atomPatch)));
    await act(async () => {
      vi.advanceTimersByTime(16);
      await Promise.resolve();
    });
    expect(onCreateBlock).toHaveBeenCalledTimes(2);
    expect(onCreateBlock).toHaveBeenNthCalledWith(2, expect.objectContaining({
      lectureId: prior.lectureId, afterBlockId: saved.id, type: 'paragraph', contentMd: '',
    }));
    await act(async () => root!.render(view([prior, saved, continuation], continuationPatch)));
    await act(async () => {
      vi.advanceTimersByTime(1100);
      await Promise.resolve();
    });
    const expectedEditButton = label === 'Formula' ? 'Edit math formula'
      : label === 'Code' ? 'Edit code block'
        : label === 'Chart' ? 'Edit visual' : 'Edit table';
    const editButton = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Edit "]')]
      .find((button) => button.getAttribute('aria-label') === expectedEditButton);
    expect(editButton).toBeDefined();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(editor.state.selection.constructor.name).not.toBe('NodeSelection');
    const fieldId = label === 'Formula' ? 'math-formula-created-atom'
      : label === 'Code' ? 'code-body-created-atom'
        : label === 'Chart' ? 'visual-source-created-atom' : 'table-body-created-atom';
    expect(document.activeElement).toBe(document.getElementById(fieldId));

    const done = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === 'Done')!;
    await act(async () => done.click());
    await act(async () => {
      vi.advanceTimersByTime(32);
      await Promise.resolve();
    });
    expect(editor.state.selection.$from.parent.attrs.blockId).toBe(continuation.id);
    editor.commands.insertContent('Continued text');
    await act(async () => {
      vi.advanceTimersByTime(280);
      await Promise.resolve();
    });
    expect(onEditBlock).toHaveBeenCalledWith(expect.objectContaining({
      lectureId: prior.lectureId,
      blockId: continuation.id,
      contentMd: 'Continued text',
    }));
  });

  it('hydrates only HTTP and HTTPS link marks in saved Markdown', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const markdown = '[HTTPS](https://example.com) [HTTP](http://example.net) ' +
      '[script](javascript:void(0)) [data](data:text/plain,blocked) [mail](mailto:notes@example.com)';
    const editor = createLivingEditor({
      element: container,
      blocks: [makeBlock({ contentMd: markdown })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    try {
      expect(Array.from(container.querySelectorAll('a'), (a) => a.getAttribute('href')))
        .toEqual(['https://example.com', 'http://example.net']);
      expect(container.textContent).toContain('script data mail');
      expect(container.innerHTML).not.toContain('javascript:');
      expect(container.innerHTML).not.toContain('data:text/plain');
      const stored = extractBlockContentMd(editor.state.doc.child(0)).contentMd;
      expect(parseInlineMarkdown(stored).filter((node) => node.marks?.some((mark) => mark.type === 'link')))
        .toHaveLength(2);
      expect(editor.commands.setLink({ href: 'data:text/plain,blocked' })).toBe(false);
    } finally {
      editor.destroy();
    }
  });

  it('round-trips a literal imported note through editor serialization without adding marks', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const literal = '[source](https://example.com) **bold** <u>underline</u> &#91;';
    const editor = createLivingEditor({
      element: container,
      blocks: [makeBlock({ contentMd: escapeMarkdownText(literal), audioStartMs: 0, audioEndMs: 0 })],
      editable: true,
      onSeekAudio: vi.fn(),
    });
    try {
      expect(editor.state.doc.firstChild?.textContent).toBe(literal);
      expect(container.querySelector('a, strong, u')).toBeNull();
      const stored = extractBlockContentMd(editor.state.doc.child(0)).contentMd;
      editor.commands.setContent({ type: 'doc', content: [{
        type: 'paragraph', content: parseInlineMarkdown(stored),
      }] });
      expect(editor.state.doc.firstChild?.textContent).toBe(literal);
      expect(container.querySelector('a, strong, u')).toBeNull();
    } finally {
      editor.destroy();
    }
  });

  it('keeps retracted block with .vn-strike-layer in DOM across onPatchConsumed until 1000ms completes', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', contentMd: 'Keep me' });
    const b2 = makeBlock({ id: 'b2', sortKey: 'a1', contentMd: 'Retract me slowly' });
    const b3 = makeBlock({ id: 'b3', sortKey: 'a2', contentMd: 'Stay below' });

    const patch: ApplyPatchOpsPayload = {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'b2', reason: 'Corrected' }],
    };

    const renderWith = (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      act(() => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={pendingPatch ? 2 : 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="live"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onPatchConsumed={() => {
              // Simulate WorkspaceShell immediately clearing pendingPatch from queue
              renderWith(blocks, null);
            }}
          />,
        );
      });
    };

    renderWith([b1, b2, b3], null);
    expect(container.querySelectorAll('[data-block-id]')).toHaveLength(3);

    // Bridge delivers ApplyPatchOps and updates state.blocks immediately without b2
    renderWith([b1, b3], patch);

    // At t=150ms (well after onPatchConsumed cleared pendingPatch), b2 + .vn-strike-layer MUST still be in DOM!
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(container.querySelector('[data-block-id="b2"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-block-id="b2"] .vn-strike-layer')).toHaveLength(1);
    expect(container.querySelectorAll('[data-block-id="b2"] .vn-strike-bar').length).toBeGreaterThanOrEqual(1);

    // After full 1000ms retract animation, b2 is cleanly removed
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(container.querySelector('[data-block-id="b2"]')).toBeNull();
    expect(Array.from(container.querySelectorAll('[data-block-id]')).map((e) => e.getAttribute('data-block-id'))).toEqual([
      'b1',
      'b3',
    ]);
  });

  it('replace mutation preserves original block position for both first and middle blocks', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', contentMd: 'Block 1' });
    const b2 = makeBlock({ id: 'b2', sortKey: 'a1', contentMd: 'Block 2' });
    const b3 = makeBlock({ id: 'b3', sortKey: 'a2', contentMd: 'Block 3' });
    const b1New = makeBlock({ id: 'b1_new', contentMd: 'Block 1 replaced', revision: 2 });

    const patch: ApplyPatchOpsPayload = {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'b1', replacement: b1New }],
    };

    const renderWith = (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      act(() => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={pendingPatch ? 2 : 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="live"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onPatchConsumed={() => {
              renderWith(blocks, null);
            }}
          />,
        );
      });
    };

    renderWith([b1, b2, b3], null);
    renderWith([b1New, b2, b3], patch);

    act(() => {
      vi.advanceTimersByTime(1050);
    });

    const ids = Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
      el.getAttribute('data-block-id'),
    );
    expect(ids).toEqual(['b1_new', 'b2', 'b3']);
  });

  it('updateBlockInEditor skips replaceWith in edit mode when content matches and selection is inside the block', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const b1 = makeBlock({ id: 'b1', contentMd: 'Hello world', revision: 1 });
    const editor = createLivingEditor({
      element: host,
      blocks: [b1],
      editable: true,
      onSeekAudio: vi.fn(),
    });

    // Place selection inside b1 at pos 6
    editor.commands.setTextSelection(6);
    const dispatchSpy = vi.spyOn(editor.view, 'dispatch');

    updateBlockInEditor(editor, { ...b1, status: 'user_locked', revision: 2 });
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(editor.state.selection.from).toBe(6);

    editor.destroy();
  });

  it('InlineMathNode renders >= 44x44 touch target in edit mode and Exam Tip uses --success-text', async () => {
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'b_math', type: 'paragraph', contentMd: 'Complexity is $O(\\log n)$.' }),
      makeBlock({ id: 'b_tip', type: 'callout', calloutKind: 'exam_tip', contentMd: 'Always check base cases.' }),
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
      vi.advanceTimersByTime(50);
    });

    const inlineMathBtn = container.querySelector('button[aria-label="Edit math formula"]');
    expect(inlineMathBtn).not.toBeNull();
    expect(inlineMathBtn?.className).toContain('min-h-[44px]');
    expect(inlineMathBtn?.className).toContain('min-w-[44px]');

    const calloutEl = container.querySelector('.vn-callout[data-kind="exam_tip"]');
    expect(calloutEl).not.toBeNull();
    const headerDiv = calloutEl?.querySelector('div') as HTMLElement | null;
    expect(headerDiv?.style.color).toBe('var(--success-text)');
    const labelEl = calloutEl?.querySelector('[data-callout-label]');
    expect(labelEl).not.toBeNull();
    expect(labelEl?.textContent).toContain('Exam Tip');
  });

  it('skips scheduling UserEditBlock in onUpdate while editor.view.composing is true', async () => {
    const onEditBlock = vi.fn();
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', contentMd: 'Xin chao' });

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={[b1]}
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
    const view = capturedEditor!.view;

    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      view.dispatch(capturedEditor!.state.tr.insertText('a', 2));
      vi.advanceTimersByTime(350);
    });
    expect(onEditBlock).not.toHaveBeenCalled();

    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      view.dispatch(capturedEditor!.state.tr.insertText('b', 3));
      vi.advanceTimersByTime(350);
    });
    expect(onEditBlock).toHaveBeenCalledTimes(1);
  });

  it('keeps capture notes read-only until the user switches to Edit mode', () => {
    const block = makeBlock({ id: 'capture-editable', contentMd: 'Handwritten note' });
    const fixture = mountCaptureEditor([block]);
    expect(fixture.editor.isEditable).toBe(false);
    expect(fixture.editor.view.dom.getAttribute('contenteditable')).toBe('false');

    renderCaptureEditor('edit', true, 1, [block], fixture.onEditBlock, fixture.onLockBlock);
    expect(fixture.editor.isEditable).toBe(true);
    expect(fixture.editor.view.dom.getAttribute('contenteditable')).toBe('true');
  });

  it('applies HydrateState while capture remains active in Read mode', () => {
    const block = makeBlock({ id: 'capture-live-hydrate', contentMd: 'Before pause' });
    const fixture = mountCaptureEditor([block]);
    const hydratedBlock = makeBlock({
      ...block,
      contentMd: 'After pause',
      revision: block.revision + 1,
    });

    renderCaptureEditor(
      'live',
      true,
      2,
      [hydratedBlock],
      fixture.onEditBlock,
      fixture.onLockBlock,
    );

    expect(fixture.editor.state.doc.textContent).toContain('After pause');
    expect(fixture.editor.state.doc.textContent).not.toContain('Before pause');
  });

  it('accepts a newer host revision for a user-locked block', () => {
    const block = makeBlock({
      id: 'assistant-update',
      contentMd: 'Old user-locked content',
      status: 'user_locked',
      revision: 1,
    });
    const fixture = mountCaptureEditor([block]);
    const hostUpdate = makeBlock({
      ...block,
      contentMd: 'Newer restored content',
      revision: 2,
    });

    renderCaptureEditor(
      'live',
      true,
      2,
      [hostUpdate],
      fixture.onEditBlock,
      fixture.onLockBlock,
    );

    expect(fixture.editor.state.doc.textContent).toContain('Newer restored content');
    expect(fixture.editor.state.doc.textContent).not.toContain('Old user-locked content');
  });

  it('keeps capture edits through HydrateState and locks the edited block before syncing', async () => {
    const block = makeBlock({ id: 'capture-hydrate', contentMd: 'Typed during capture' });
    const serverBlock = makeBlock({ id: 'server-b2', contentMd: 'Before hydrate' });
    const fixture = mountCaptureEditor([block, serverBlock], 'edit');
    const { editor, onEditBlock, onLockBlock } = fixture;

    await act(async () => {
      editor.view.dispatch(editor.state.tr.insertText('Edited ', 1));
      vi.advanceTimersByTime(300);
    });

    expect(onEditBlock).toHaveBeenCalled();
    expect(onLockBlock).toHaveBeenCalledWith('lec_1', 'capture-hydrate');
    expect(
      container?.querySelector('[data-block-id="capture-hydrate"]')?.getAttribute('data-block-status'),
    ).toBe('user_locked');
    expect(editor.state.doc.textContent).toContain('Edited Typed during capture');

    const optimisticBlocks = [
      makeBlock({
        ...block,
        contentMd: 'Edited Typed during capture',
        status: 'user_locked',
      }),
      serverBlock,
    ];
    renderCaptureEditor('edit', true, 2, optimisticBlocks, onEditBlock, onLockBlock);
    expect(editor.state.doc.textContent).toContain('Edited Typed during capture');

    const hydratedBlocks = [
      makeBlock({
        ...block,
        contentMd: 'Hydrated server text',
        revision: block.revision + 1,
      }),
      makeBlock({ ...serverBlock, contentMd: 'Updated by server', revision: serverBlock.revision + 1 }),
    ];
    renderCaptureEditor('edit', true, 3, hydratedBlocks, onEditBlock, onLockBlock);
    expect(editor.state.doc.textContent).toContain('Edited Typed during capture');
    expect(editor.state.doc.textContent).toContain('Before hydrate');

    const acknowledgedBlocks = [
      makeBlock({
        ...block,
        contentMd: 'Edited Typed during capture',
        status: 'user_locked',
        revision: block.revision + 2,
      }),
      hydratedBlocks[1]!,
    ];
    renderCaptureEditor('edit', true, 4, acknowledgedBlocks, onEditBlock, onLockBlock);
    const laterHydrate = [
      makeBlock({
        ...block,
        contentMd: 'New AI content after acknowledgement',
        revision: block.revision + 3,
        status: 'stable',
      }),
      hydratedBlocks[1]!,
    ];
    renderCaptureEditor('live', false, 5, laterHydrate, onEditBlock, onLockBlock);
    expect(editor.state.doc.textContent).toContain('New AI content after acknowledgement');
    expect(editor.state.doc.textContent).not.toContain('Edited Typed during capture');
    expect(editor.state.doc.textContent).toContain('Updated by server');
    expect(onLockBlock.mock.invocationCallOrder[0]).toBeLessThan(onEditBlock.mock.invocationCallOrder[0]!);
  });

  it('finishes deferred HydrateState if capture stops without an IME compositionend event', async () => {
    const block = makeBlock({ id: 'capture-ime', contentMd: 'Xin chao' });
    const fixture = mountCaptureEditor([block], 'edit');
    const { editor, onEditBlock, onLockBlock } = fixture;

    await startCaptureComposition(editor);

    const hydratedBlocks = [makeBlock({ ...block, contentMd: 'Hydrated server text' })];
    renderCaptureEditor('live', false, 2, hydratedBlocks, onEditBlock, onLockBlock);
    expect(editor.state.doc.textContent).toContain('Xin chao Viet');

    Object.defineProperty(editor.view, 'composing', { configurable: true, value: false });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });

    expect(onEditBlock).toHaveBeenCalled();
    expect(onLockBlock).toHaveBeenCalledWith('lec_1', 'capture-ime');
    expect(editor.state.doc.textContent).toContain('Xin chao Viet');
    expect(editor.state.doc.textContent).not.toContain('Hydrated server text');
  });

  it('bounds composition retries and flushes the last edit when WebView omits compositionend', async () => {
    const block = makeBlock({ id: 'capture-ime-timeout', contentMd: 'Xin chao' });
    const fixture = mountCaptureEditor([block], 'edit');
    const { editor, onEditBlock, onLockBlock } = fixture;

    await startCaptureComposition(editor);

    const hydratedBlocks = [makeBlock({ ...block, contentMd: 'Hydrated server text' })];
    renderCaptureEditor('live', false, 2, hydratedBlocks, onEditBlock, onLockBlock);
    expect(editor.state.doc.textContent).toContain('Xin chao Viet');

    await act(async () => {
      vi.advanceTimersByTime(3_100);
      await Promise.resolve();
    });

    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({ blockId: 'capture-ime-timeout', contentMd: 'Xin chao Viet' }),
    );
    expect(onLockBlock).toHaveBeenCalledWith('lec_1', 'capture-ime-timeout');
    expect(editor.state.doc.textContent).toContain('Xin chao Viet');
    expect(editor.state.doc.textContent).not.toContain('Hydrated server text');
  });

  it('continues applying queued AI patches and HydrateState after the stale WebView composition timeout', async () => {
    const block = makeBlock({ id: 'stale-composition', contentMd: 'Before AI update' });
    const fixture = mountCaptureEditor([block], 'edit');
    const view = fixture.editor.view;
    Object.defineProperty(view, 'composing', { configurable: true, value: true });
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));

    const updatedBlock = makeBlock({
      ...block,
      contentMd: 'AI update after timeout',
      revision: block.revision + 1,
    });
    renderCaptureEditor(
      'live',
      false,
      2,
      [updatedBlock],
      fixture.onEditBlock,
      fixture.onLockBlock,
      {
        lectureId: 'lec_1',
        revision: 2,
        mutations: [{ type: 'update', block: updatedBlock }],
      },
    );
    expect(view.dom.textContent).toContain('Before AI update');

    await act(async () => {
      vi.advanceTimersByTime(3_100);
      await Promise.resolve();
    });

    expect(view.dom.textContent).toContain('AI update after timeout');

    const secondHydrate = makeBlock({
      ...updatedBlock,
      contentMd: 'Second hydrate after timeout',
      revision: updatedBlock.revision + 1,
    });
    renderCaptureEditor(
      'live',
      false,
      3,
      [secondHydrate],
      fixture.onEditBlock,
      fixture.onLockBlock,
    );

    expect(view.dom.textContent).toContain('Second hydrate after timeout');
  });

  it('preserves position and latest content when update(replacement.id) arrives during replace retract window', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', contentMd: 'Original v1' });
    const b2 = makeBlock({ id: 'b2', sortKey: 'a1', contentMd: 'Second block' });
    const b1NewV1 = makeBlock({ id: 'b1_new', contentMd: 'Refined v1', revision: 2 });
    const b1NewV2 = makeBlock({ id: 'b1_new', contentMd: 'Refined v2', revision: 3 });

    const replacePatch: ApplyPatchOpsPayload = {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'b1', replacement: b1NewV1 }],
    };
    const updatePatch: ApplyPatchOpsPayload = {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'update', block: b1NewV2 }],
    };

    const renderWith = (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      act(() => {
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
              renderWith(blocks, null);
            }}
          />,
        );
      });
    };

    renderWith([b1, b2], null);
    renderWith([b1NewV1, b2], replacePatch);

    act(() => {
      vi.advanceTimersByTime(50);
    });
    renderWith([b1NewV2, b2], updatePatch);

    act(() => {
      vi.advanceTimersByTime(1050);
    });

    const blockEls = Array.from(container.querySelectorAll('[data-block-id]'));
    expect(blockEls.map((el) => el.getAttribute('data-block-id'))).toEqual(['b1_new', 'b2']);
    expect(blockEls[0]?.textContent).toContain('Refined v2');
  });

  it('hydrates blocks from HydrateState even if HydrateState arrived while pendingPatch was non-null', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', contentMd: 'Old block 1' });
    const b2 = makeBlock({ id: 'b2', sortKey: 'a1', contentMd: 'Old block 2' });
    const b3 = makeBlock({ id: 'b3', sortKey: 'a2', contentMd: 'Appended block 3', revision: 2 });
    const b9 = makeBlock({ id: 'b9', contentMd: 'Hydrated block 9', revision: 10 });

    const pendingInsert: ApplyPatchOpsPayload = {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'insert', afterBlockId: 'b2', block: b3 }],
    };

    let pushState: ((gen: number, nextBlocks: NoteBlock[], patch: ApplyPatchOpsPayload | null) => void) | null = null;

    function HydrateHarness() {
      const [gen, setGen] = useState(1);
      const [currBlocks, setCurrBlocks] = useState<NoteBlock[]>([b1, b2]);
      const [patch, setPatch] = useState<ApplyPatchOpsPayload | null>(null);
      pushState = (nextGen, nextBlocks, nextPatch) => {
        setGen(nextGen);
        setCurrBlocks(nextBlocks);
        setPatch(nextPatch);
      };
      return (
        <LivingEditor
          lectureId="lec_1"
          revision={patch?.revision ?? 1}
          hydrateGeneration={gen}
          blocks={currBlocks}
          pendingPatch={patch}
          mode="live"
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
          onPatchConsumed={() => setPatch(null)}
        />
      );
    }

    await act(async () => {
      root!.render(<HydrateHarness />);
      await Promise.resolve();
    });

    await act(async () => {
      pushState!(2, [b9], pendingInsert);
      await Promise.resolve();
    });

    const ids = Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
      el.getAttribute('data-block-id'),
    );
    expect(ids).toEqual(['b9']);
  });

  it('React NodeViews stop ProseMirror mousedown on interactive buttons so NodeSelection does not steal clicks', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const blocks: NoteBlock[] = [
      makeBlock({ id: 'b_p', type: 'paragraph', contentMd: 'Intro with $x^2$' }),
      makeBlock({ id: 'b_code', sortKey: 'a1', type: 'code', codeLang: 'cpp', contentMd: 'int a = 1;' }),
      makeBlock({ id: 'b_math', sortKey: 'a2', type: 'math', contentMd: 'a^2 + b^2 = c^2' }),
      makeBlock({ id: 'b_call', sortKey: 'a3', type: 'callout', calloutKind: 'note', contentMd: 'Note text' }),
      makeBlock({ id: 'b_bm', sortKey: 'a4', type: 'audio_bookmark', contentMd: 'Missed' }),
    ];

    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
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

    const capturedEditor = setEditableSpy.mock.instances[0] as Editor;
    expect(capturedEditor).toBeDefined();

    const interactiveBtns = [
      container.querySelector('[data-block-id="b_code"] button[aria-label="Edit code block"]'),
      container.querySelector('[data-block-id="b_math"] button[aria-label="Edit math formula"]'),
      container.querySelector('[data-block-id="b_p"] button[aria-label="Edit math formula"]'),
      container.querySelector('[data-block-id="b_call"] button.vn-ts-chip'),
      container.querySelector('[data-block-id="b_bm"] button'),
    ];
    for (const btn of interactiveBtns) {
      expect(btn).not.toBeNull();
      const mousedownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      Object.defineProperty(mousedownEvent, 'target', { value: btn });
      let stopped = false;
      let cur: Element | null = btn;
      while (cur && cur !== capturedEditor.view.dom) {
        const desc = (cur as unknown as { pmViewDesc?: { stopEvent?: (e: Event) => boolean } }).pmViewDesc;
        if (desc?.stopEvent?.(mousedownEvent)) {
          stopped = true;
          break;
        }
        cur = cur.parentElement;
      }
      expect(stopped).toBe(true);
    }
  });

  it('handles retract(replacement.id) and insert(afterBlockId: replacement.id) during replace retract window', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', contentMd: 'Block 1' });
    const b2 = makeBlock({ id: 'b2', sortKey: 'a2', contentMd: 'Block 2' });
    const b1New = makeBlock({ id: 'b1_new', contentMd: 'Block 1 new', revision: 2 });
    const bAfter = makeBlock({ id: 'b_after', sortKey: 'a1', contentMd: 'After replacement', revision: 3 });

    const renderWith = (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      act(() => {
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
            onPatchConsumed={() => renderWith(blocks, null)}
          />,
        );
      });
    };

    // Case 1: insert after pending replacement preserves exact order [b1_new, b_after, b2]
    renderWith([b1, b2], null);
    renderWith([b1New, b2], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'b1', replacement: b1New }],
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    renderWith([b1New, bAfter, b2], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: 'b1_new', block: bAfter }],
    });
    act(() => {
      vi.advanceTimersByTime(1050);
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((e) => e.getAttribute('data-block-id')),
    ).toEqual(['b1_new', 'b_after', 'b2']);

    // Case 2: retract(replacement.id) during retract window prevents inserting retracted replacement
    const b2New = makeBlock({ id: 'b2_new', sortKey: 'a2', contentMd: 'Block 2 temp', revision: 4 });
    renderWith([b1New, bAfter, b2New], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [{ type: 'replace', retractedBlockId: 'b2', replacement: b2New }],
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    renderWith([b1New, bAfter], {
      lectureId: 'lec_1',
      revision: 5,
      mutations: [{ type: 'retract', blockId: 'b2_new' }],
    });
    act(() => {
      vi.advanceTimersByTime(1050);
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((e) => e.getAttribute('data-block-id')),
    ).toEqual(['b1_new', 'b_after']);
  });

  it('applies ApplyPatchOps after same-lecture HydrateState resets revision', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', contentMd: 'Hydrated block 1', revision: 1 });
    const bOld = makeBlock({ id: 'b_old', sortKey: 'a1', contentMd: 'Pre-hydrate block', revision: 2 });
    const b2New = makeBlock({ id: 'b2_new', sortKey: 'a1', contentMd: 'Post-hydrate block', revision: 2 });

    const renderWith = (gen: number, blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      act(() => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={gen}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="live"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onPatchConsumed={() => {
              renderWith(gen, blocks, null);
            }}
          />,
        );
      });
    };

    // HydrateState(lec_1, rev=1, gen=1)
    renderWith(1, [b1], null);
    // ApplyPatchOps(rev=2)
    renderWith(1, [b1, bOld], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'insert', afterBlockId: 'b1', block: bOld }],
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((e) => e.getAttribute('data-block-id')),
    ).toEqual(['b1', 'bOld'.replace('bOld', 'b_old')]);

    // Same-lecture HydrateState(lec_1, rev=1, gen=2) resets document and revision
    renderWith(2, [b1], null);
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((e) => e.getAttribute('data-block-id')),
    ).toEqual(['b1']);

    // Subsequent ApplyPatchOps(rev=2, insert b2_new) must NOT be dropped!
    renderWith(2, [b1, b2New], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'insert', afterBlockId: 'b1', block: b2New }],
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((e) => e.getAttribute('data-block-id')),
    ).toEqual(['b1', 'b2_new']);
  });

  it('CodeBlockView updates Shiki theme live when LivingEditor theme toggles light -> dark -> light', { timeout: 15_000 }, async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const codeBlock = makeBlock({
      id: 'b_code',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int height(Node* n) {\n  return n ? n->height : 0;\n}',
    });

    const renderTheme = async (theme: 'light' | 'dark') => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={1}
            hydrateGeneration={1}
            blocks={[codeBlock]}
            pendingPatch={null}
            mode="live"
            theme={theme}
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderTheme('light');
    const lightPre = container.querySelector('[data-block-id="b_code"] pre.shiki');
    expect(lightPre?.className).toContain('github-light');

    await renderTheme('dark');
    const darkPre = container.querySelector('[data-block-id="b_code"] pre.shiki');
    expect(darkPre?.className).toContain('github-dark');
    const darkSpans = Array.from(container.querySelectorAll('[data-block-id="b_code"] pre.shiki span[style*="color"]'));
    expect(darkSpans.length).toBeGreaterThan(0);
    for (const span of darkSpans) {
      const style = span.getAttribute('style') ?? '';
      expect(style.toLowerCase()).not.toContain('#24292e');
      expect(style).not.toContain('rgb(36, 41, 46)');
    }

    await renderTheme('light');
    const backToLightPre = container.querySelector('[data-block-id="b_code"] pre.shiki');
    expect(backToLightPre?.className).toContain('github-light');
  });

  it('syncs CodeBlockView theme in the same React commit (before passive effects) and skips redundant setContent on theme-only HydrateState', { timeout: 15_000 }, async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const codeBlock = makeBlock({
      id: 'b_code',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int height(Node* n) {\n  return n ? n->height : 0;\n}',
    });

    const layoutObserved: Array<{ theme: 'light' | 'dark'; preClass: string }> = [];
    let setThemeState: ((next: 'light' | 'dark', nextGen: number) => void) | null = null;

    function ThemeSyncHarness() {
      const [theme, setTheme] = useState<'light' | 'dark'>('light');
      const [gen, setGen] = useState(1);
      setThemeState = (next, nextGen) => {
        setTheme(next);
        setGen(nextGen);
      };

      useLayoutEffect(() => {
        const pre = container?.querySelector('[data-block-id="b_code"] pre.shiki');
        if (pre) {
          layoutObserved.push({ theme, preClass: pre.className });
        }
      }, [theme]);

      return (
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={gen}
          blocks={[codeBlock]}
          pendingPatch={null}
          mode="live"
          theme={theme}
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
        />
      );
    }

    await act(async () => {
      root!.render(<ThemeSyncHarness />);
      await Promise.resolve();
    });

    const codeBlockElBefore = container.querySelector('[data-block-id="b_code"]');
    expect(codeBlockElBefore).not.toBeNull();
    layoutObserved.length = 0;

    // Trigger theme-only HydrateState (gen=2, identical blocks, theme='dark')
    await act(async () => {
      setThemeState!('dark', 2);
      await Promise.resolve();
    });

    // Must already be github-dark during Commit 1 useLayoutEffect (before passive useEffect)
    expect(layoutObserved.some((e) => e.theme === 'dark' && e.preClass.includes('github-dark'))).toBe(true);
    // Must NOT tear down & remount CodeBlockNode via redundant setContent
    expect(container.querySelector('[data-block-id="b_code"]')).toBe(codeBlockElBefore);
  });

  it('resets ScrollAnchorController.pinned when switching lectureId so Jump to live and auto-scroll work in the new lecture', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const lec1Block = makeBlock({ id: 'l1_b1', lectureId: 'lec_1', contentMd: 'Lecture 1 block' });
    const lec2Block = makeBlock({ id: 'l2_b1', lectureId: 'lec_2', contentMd: 'Lecture 2 block' });
    const lec2Insert = makeBlock({ id: 'l2_b2', lectureId: 'lec_2', sortKey: 'a1', contentMd: 'Lecture 2 appended', revision: 2 });

    let setHarnessState:
      | ((lecId: string, gen: number, blocks: NoteBlock[], patch: ApplyPatchOpsPayload | null) => void)
      | null = null;

    function CrossLectureScrollHarness() {
      const [lecId, setLecId] = useState('lec_1');
      const [gen, setGen] = useState(1);
      const [blocks, setBlocks] = useState<NoteBlock[]>([lec1Block]);
      const [patch, setPatch] = useState<ApplyPatchOpsPayload | null>(null);
      setHarnessState = (nextLecId, nextGen, nextBlocks, nextPatch) => {
        setLecId(nextLecId);
        setGen(nextGen);
        setBlocks(nextBlocks);
        setPatch(nextPatch);
      };
      return (
        <LivingEditor
          lectureId={lecId}
          revision={patch?.revision ?? 1}
          hydrateGeneration={gen}
          blocks={blocks}
          pendingPatch={patch}
          mode="live"
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
          onPatchConsumed={() => setPatch(null)}
        />
      );
    }

    await act(async () => {
      root!.render(<CrossLectureScrollHarness />);
      await Promise.resolve();
    });

    const scroller = container.querySelector('.vn-canvas-scroll') as HTMLElement;
    expect(scroller).not.toBeNull();
    let fakeScrollTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => fakeScrollTop,
      set: (v: number) => {
        fakeScrollTop = v;
      },
      configurable: true,
    });
    const scrollToSpy = vi.fn((opts?: ScrollToOptions | number) => {
      if (typeof opts === 'object' && opts && typeof opts.top === 'number') {
        fakeScrollTop = opts.top;
      }
    });
    scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;

    // 1. Scroll up in Lecture 1 -> Jump to live becomes visible
    await act(async () => {
      fakeScrollTop = 60;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(
      Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Jump to live'),
      ),
    ).toBeDefined();

    // 2. Switch to Lecture 2 -> Jump to live resets to pinned (hidden), then scrolling up in Lecture 2 MUST show Jump to live
    await act(async () => {
      setHarnessState!('lec_2', 2, [lec2Block], null);
      await Promise.resolve();
    });
    await act(async () => {
      fakeScrollTop = 60;
      scroller.dispatchEvent(new Event('scroll'));
    });
    const jumpBtnInLec2 = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Jump to live'),
    );
    expect(jumpBtnInLec2).toBeDefined();

    // 3. Click Jump to live -> pins again -> subsequent live insert auto-scrolls to bottom
    scrollToSpy.mockClear();
    await act(async () => {
      jumpBtnInLec2!.click();
    });
    expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ top: 1200 }));

    scrollToSpy.mockClear();
    await act(async () => {
      setHarnessState!('lec_2', 2, [lec2Block, lec2Insert], {
        lectureId: 'lec_2',
        revision: 2,
        mutations: [{ type: 'insert', afterBlockId: 'l2_b1', block: lec2Insert }],
      });
      await Promise.resolve();
    });
    expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ top: 1200, behavior: 'auto' }));
  });

  it('keeps pinned=true on cross-lecture HydrateState in edit mode despite async scrollTop=0 event, and auto-scrolls on edit->live', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const lec1Block = makeBlock({ id: 'e1_b1', lectureId: 'lec_e1', contentMd: 'Edit Lecture 1' });
    const lec2Block = makeBlock({ id: 'e2_b1', lectureId: 'lec_e2', contentMd: 'Edit Lecture 2' });
    const lec2Insert = makeBlock({
      id: 'e2_b2',
      lectureId: 'lec_e2',
      sortKey: 'a1',
      contentMd: 'Edit Lecture 2 live insert',
      revision: 2,
    });

    let setHarnessState:
      | ((
          lecId: string,
          gen: number,
          blocks: NoteBlock[],
          mode: 'live' | 'edit',
          patch: ApplyPatchOpsPayload | null,
        ) => void)
      | null = null;

    function EditSwitchHarness() {
      const [lecId, setLecId] = useState('lec_e1');
      const [gen, setGen] = useState(1);
      const [blocks, setBlocks] = useState<NoteBlock[]>([lec1Block]);
      const [mode, setMode] = useState<'live' | 'edit'>('edit');
      const [patch, setPatch] = useState<ApplyPatchOpsPayload | null>(null);
      setHarnessState = (nextLecId, nextGen, nextBlocks, nextMode, nextPatch) => {
        setLecId(nextLecId);
        setGen(nextGen);
        setBlocks(nextBlocks);
        setMode(nextMode);
        setPatch(nextPatch);
      };
      return (
        <LivingEditor
          lectureId={lecId}
          revision={patch?.revision ?? 1}
          hydrateGeneration={gen}
          blocks={blocks}
          pendingPatch={patch}
          mode={mode}
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
          onPatchConsumed={() => setPatch(null)}
        />
      );
    }

    await act(async () => {
      root!.render(<EditSwitchHarness />);
      await Promise.resolve();
    });

    const scroller = container.querySelector('.vn-canvas-scroll') as HTMLElement;
    expect(scroller).not.toBeNull();
    let fakeScrollTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', { value: 1084, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 664, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => fakeScrollTop,
      set: (v: number) => {
        fakeScrollTop = v;
      },
      configurable: true,
    });
    const scrollToSpy = vi.fn((opts?: ScrollToOptions | number) => {
      if (typeof opts === 'object' && opts && typeof opts.top === 'number') {
        fakeScrollTop = opts.top;
      }
    });
    scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;

    // 1. Scroll to scrollTop = 80 while in edit mode on Lecture A
    await act(async () => {
      fakeScrollTop = 80;
      scroller.dispatchEvent(new Event('scroll'));
    });

    // 2. Switch via HydrateState to overflowing Lecture B in edit mode; browser fires async scroll event at scrollTop=0
    await act(async () => {
      setHarnessState!('lec_e2', 2, [lec2Block], 'edit', null);
      await Promise.resolve();
    });
    expect(fakeScrollTop).toBe(0);

    // Simulate Chromium dispatching async scroll event on next frame at scrollTop=0
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(100);
    });

    // 3. Switch edit -> live: Jump to live MUST NOT be offered and subsequent live insert MUST auto-scroll
    scrollToSpy.mockClear();
    await act(async () => {
      setHarnessState!('lec_e2', 2, [lec2Block], 'live', null);
      await Promise.resolve();
    });
    expectJumpToLiveHidden(container);

    scrollToSpy.mockClear();
    await act(async () => {
      setHarnessState!('lec_e2', 2, [lec2Block, lec2Insert], 'live', {
        lectureId: 'lec_e2',
        revision: 2,
        mutations: [{ type: 'insert', afterBlockId: 'e2_b1', block: lec2Insert }],
      });
      await Promise.resolve();
    });
    expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ top: 1084, behavior: 'auto' }));
  });

  it('re-pins to post-portal bottom on live cross-lecture switch when prose ResizeObserver expands and ignores resize when scrolled up', async () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const lec1Block = makeBlock({ id: 'r1_b1', lectureId: 'lec_r1', contentMd: 'Lecture R1' });
    const lec2Code = makeBlock({
      id: 'r2_code',
      lectureId: 'lec_r2',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int main() { return 0; }',
    });

    let setHarnessState:
      | ((lecId: string, gen: number, blocks: NoteBlock[]) => void)
      | null = null;

    function ResizeHarness() {
      const [lecId, setLecId] = useState('lec_r1');
      const [gen, setGen] = useState(1);
      const [blocks, setBlocks] = useState<NoteBlock[]>([lec1Block]);
      setHarnessState = (nextLecId, nextGen, nextBlocks) => {
        setLecId(nextLecId);
        setGen(nextGen);
        setBlocks(nextBlocks);
      };
      return (
        <LivingEditor
          lectureId={lecId}
          revision={1}
          hydrateGeneration={gen}
          blocks={blocks}
          pendingPatch={null}
          mode="live"
          theme="light"
          activePlaybackMs={null}
          highlightedBlockId={null}
          onSeekAudio={vi.fn()}
        />
      );
    }

    await act(async () => {
      root!.render(<ResizeHarness />);
      await Promise.resolve();
    });

    expect(observeSpy).toHaveBeenCalled();

    const scroller = container.querySelector('.vn-canvas-scroll') as HTMLElement;
    let fakeScrollHeight = 1200;
    let fakeScrollTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', {
      get: () => fakeScrollHeight,
      configurable: true,
    });
    Object.defineProperty(scroller, 'clientHeight', { value: 687, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => fakeScrollTop,
      set: (v: number) => {
        fakeScrollTop = v;
      },
      configurable: true,
    });
    const scrollToSpy = vi.fn((opts?: ScrollToOptions | number) => {
      if (typeof opts === 'object' && opts && typeof opts.top === 'number') {
        fakeScrollTop = Math.max(0, Math.min(opts.top, fakeScrollHeight - 687));
      }
    });
    scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;

    // 1. Scroll up in Lecture 1
    await act(async () => {
      fakeScrollTop = 40;
      scroller.dispatchEvent(new Event('scroll'));
    });

    // 2. Switch to Lecture 2 before ReactNodeViewRenderer portals expand scrollHeight:
    //    Initially scrollHeight <= clientHeight (600 <= 687), so scrollTo clamps scrollTop to 0.
    //    Then portals mount -> scrollHeight grows to 2021 -> async pre-portal scroll event fires at scrollTop=0 -> ResizeObserver fires.
    fakeScrollHeight = 600;
    scrollToSpy.mockClear();
    await act(async () => {
      setHarnessState!('lec_r2', 2, [lec2Code]);
      await Promise.resolve();
    });
    expect(fakeScrollTop).toBe(0);

    await act(async () => {
      fakeScrollHeight = 2021;
      // Async browser scroll event from 40 -> 0 arrives after portals grew scrollHeight
      scroller.dispatchEvent(new Event('scroll'));
      // ResizeObserver notifies that prose host grew after portals mounted
      resizeCallback?.([], {} as ResizeObserver);
      vi.advanceTimersByTime(50);
      await Promise.resolve();
    });

    expect(fakeScrollTop).toBe(2021 - 687);
    expectJumpToLiveHidden(container);

    // 3. When user IS scrolled up (!pinned), ResizeObserver MUST do nothing (0.0px jump)
    await act(async () => {
      fakeScrollTop = 100;
      scroller.dispatchEvent(new Event('scroll'));
    });
    scrollToSpy.mockClear();
    await act(async () => {
      fakeScrollHeight = 2300;
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(fakeScrollTop).toBe(100);
  });

  it('cancels fill:forwards sibling FLIP animations on retract finalize even when anim.finished resolves before 1000ms', async () => {
    const animRecords: Array<{ el: Element; cancel: ReturnType<typeof vi.fn> }> = [];
    Element.prototype.animate = vi.fn(function (this: Element) {
      const cancel = vi.fn();
      animRecords.push({ el: this, cancel });
      return {
        cancel,
        finish: vi.fn(),
        finished: Promise.resolve() as unknown as Promise<Animation>,
      } as unknown as Animation;
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', contentMd: 'Retract above code' });
    const b2 = makeBlock({
      id: 'b2_code',
      sortKey: 'a1',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int main() { return 0; }',
    });

    const patch: ApplyPatchOpsPayload = {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'b1', reason: 'Corrected' }],
    };

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={pendingPatch ? 2 : 1}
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
    animRecords.length = 0;
    await renderWith([b2], patch);

    // Advance to Phase 3 (750ms) and flush microtasks so anim.finished resolves BEFORE 1000ms finalize
    await act(async () => {
      vi.advanceTimersByTime(800);
      await Promise.resolve();
      await Promise.resolve();
    });

    const siblingAnims = animRecords.filter(
      (r) => (r.el as HTMLElement).getAttribute?.('data-block-id') === 'b2_code',
    );
    expect(siblingAnims.length).toBeGreaterThanOrEqual(1);

    // Finalize at >= 1000ms MUST cancel the sibling FLIP animation so fill:forwards does not stick
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    for (const rec of siblingAnims) {
      expect(rec.cancel).toHaveBeenCalledTimes(1);
    }
  });

  it('batches same-patch multi-retract in LivingEditor so CodeBlockNode animates once with cumulative shift', async () => {
    const animRecords: Array<{ el: Element; keyframes: Keyframe[] | PropertyIndexedKeyframes | null }> = [];
    Element.prototype.animate = vi.fn(function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    ) {
      animRecords.push({ el: this, keyframes });
      return {
        cancel: vi.fn(),
        finish: vi.fn(),
        finished: Promise.resolve() as unknown as Promise<Animation>,
      } as unknown as Animation;
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'mb1', contentMd: 'Retract 1' });
    const b2 = makeBlock({ id: 'mb2', sortKey: 'a1', contentMd: 'Retract 2' });
    const b3 = makeBlock({
      id: 'mb3_code',
      sortKey: 'a2',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int x = 1;',
    });

    const patch: ApplyPatchOpsPayload = {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [
        { type: 'retract', blockId: 'mb1', reason: 'Corrected' },
        { type: 'retract', blockId: 'mb2', reason: 'Corrected' },
      ],
    };

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={pendingPatch ? 2 : 1}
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

    await renderWith([b1, b2, b3], null);
    for (const [idx, id] of ['mb1', 'mb2', 'mb3_code'].entries()) {
      const el = container.querySelector(`[data-block-id="${id}"]`) as HTMLElement;
      el.getBoundingClientRect = () =>
        ({
          top: idx * 52,
          left: 0,
          right: 400,
          bottom: (idx + 1) * 52,
          width: 400,
          height: 52,
          x: 0,
          y: idx * 52,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    animRecords.length = 0;
    await renderWith([b3], patch);

    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    const codeAnims = animRecords.filter(
      (r) => (r.el as HTMLElement).getAttribute?.('data-block-id') === 'mb3_code',
    );
    expect(codeAnims).toHaveLength(1);
    expect(codeAnims[0]!.keyframes).toEqual([
      { transform: 'translateY(0)' },
      { transform: 'translateY(-104px)' },
    ]);

    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(container.querySelector('[data-block-id="mb1"]')).toBeNull();
    expect(container.querySelector('[data-block-id="mb2"]')).toBeNull();
    expect(container.querySelector('[data-block-id="mb3_code"]')).not.toBeNull();
  });

  it('serializes same-batch replace(r1->r1_new) + retract(r2) in LivingEditor without clobbering c1 FLIP', async () => {
    const animRecords: Array<{
      el: Element;
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null;
      cancelled: boolean;
    }> = [];
    Element.prototype.animate = vi.fn(function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    ) {
      const rec = { el: this, keyframes, cancelled: false };
      animRecords.push(rec);
      return {
        cancel: () => {
          rec.cancelled = true;
        },
        finish: vi.fn(),
        finished: Promise.resolve() as unknown as Promise<Animation>,
      } as unknown as Animation;
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Replace me' });
    const r2 = makeBlock({ id: 'r2', sortKey: 'a2', contentMd: 'Retract me too' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a3', contentMd: 'Bottom paragraph' });
    const r1New = makeBlock({
      id: 'r1_new',
      sortKey: 'a1',
      contentMd: 'Tall replacement line 1\nLine 2\nLine 3\nLine 4',
      revision: 2,
    });

    const patch: ApplyPatchOpsPayload = {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [
        { type: 'replace', retractedBlockId: 'r1', replacement: r1New },
        { type: 'retract', blockId: 'r2', reason: 'Consolidated' },
      ],
    };

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={pendingPatch ? 2 : 1}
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

    await renderWith([p0, r1, r2, c1], null);

    // Mock dynamic heights so FLIP measures non-zero deltas
    const heights: Record<string, number> = { p0: 52, r1: 52, r1_new: 174, r2: 52, c1: 52 };
    const origQuery = container.querySelectorAll.bind(container);
    const applyRects = () => {
      let y = 0;
      for (const el of Array.from(origQuery('[data-block-id]'))) {
        const id = el.getAttribute('data-block-id') ?? '';
        const h = heights[id] ?? 52;
        const top = y;
        (el as HTMLElement).getBoundingClientRect = () =>
          ({ top, left: 0, right: 400, bottom: top + h, width: 400, height: h, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
        y += h;
      }
    };
    applyRects();

    // Re-apply rects whenever DOM mutates so animateInsert batch READ 2 sees post-insert positions
    const mo = new MutationObserver(() => applyRects());
    mo.observe(container, { childList: true, subtree: true });

    animRecords.length = 0;
    await renderWith([p0, r1New, c1], patch);

    // At t=1050ms: r1 committed, r1_new inserted, r2 STILL in DOM waiting for 260ms insert FLIP
    await act(async () => {
      vi.advanceTimersByTime(1050);
    });
    expect(container.querySelector('[data-block-id="r1"]')).toBeNull();
    expect(container.querySelector('[data-block-id="r1_new"]')).not.toBeNull();
    expect(container.querySelector('[data-block-id="r2"]')).not.toBeNull();
    // c1 must currently have ONLY the insert FLIP (-122px -> 0), NOT r2's -52px collapse FLIP yet
    const c1AnimsAt1050 = animRecords.filter(
      (r) => (r.el as HTMLElement).getAttribute?.('data-block-id') === 'c1',
    );
    const c1CollapseAt1050 = c1AnimsAt1050.find(
      (r) =>
        !r.cancelled &&
        Array.isArray(r.keyframes) &&
        r.keyframes.some((k) => k.transform === 'translateY(-52px)'),
    );
    expect(c1CollapseAt1050).toBeUndefined();

    // At t=1550ms: r2 Phase 3 completed cleanly, final order [p0, r1_new, c1]
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    mo.disconnect();
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0', 'r1_new', 'c1']);
    expect(container.querySelector('[data-block-id="c1"]')?.getAttribute('data-animating')).toBeNull();
  });

  it('defers insert during retract Phase 3 in LivingEditor and handles update/retract of deferred insert', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Retracting' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a2', contentMd: 'Tail' });
    const n2 = makeBlock({ id: 'n2', sortKey: 'a1', contentMd: 'Inserted v1', revision: 3 });
    const n2Updated = makeBlock({ id: 'n2', sortKey: 'a1', contentMd: 'Inserted v2', revision: 4 });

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

    await renderWith([p0, r1, c1], null);
    await renderWith([p0, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'r1', reason: 'Corrected' }],
    });

    // Advance into Phase 3 (t=800ms)
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    // Insert n2 mid-Phase-3 -> deferred until 1000ms
    await renderWith([p0, n2, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: 'p0', block: n2 }],
    });
    expect(container.querySelector('[data-block-id="n2"]')).toBeNull();
    expect(container.querySelector('[data-block-id="r1"]')).not.toBeNull();

    // Update n2 while still deferred (t=850ms)
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    await renderWith([p0, n2Updated, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [{ type: 'update', block: n2Updated }],
    });
    expect(container.querySelector('[data-block-id="n2"]')).toBeNull();

    // At t=1050ms: r1 is gone, n2 is inserted with updated text in exact position [p0, n2, c1]
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0', 'n2', 'c1']);
    expect(container.querySelector('[data-block-id="n2"]')?.textContent).toContain('Inserted v2');
  });

  it('S3: deferred insert(n2, afterBlockId: r1_new) mid-Phase-3 of replace(r1->r1_new) places n2 right after r1_new', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Replacing me' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a3', contentMd: 'Tail block' });
    const r1New = makeBlock({ id: 'r1_new', sortKey: 'a1', contentMd: 'Replacement r1_new', revision: 2 });
    const n2 = makeBlock({ id: 'n2', sortKey: 'a2', contentMd: 'Inserted after r1_new', revision: 3 });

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

    await renderWith([p0, r1, c1], null);
    await renderWith([p0, r1New, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'r1', replacement: r1New }],
    });

    // Advance into Phase 3 (800ms)
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    // Deferred insert referencing r1_new
    await renderWith([p0, r1New, n2, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: 'r1_new', block: n2 }],
    });

    // Complete Phase 3 + drain queues
    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0', 'r1_new', 'n2', 'c1']);
  });

  it('S9: replace(x -> x_new) targeting deferred insert(x) mid-Phase-3 replaces x in place without duplicating x', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Retracting r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a2', contentMd: 'Tail block' });
    const x = makeBlock({ id: 'x', sortKey: 'a1', contentMd: 'Draft x', revision: 3 });
    const xNew = makeBlock({ id: 'x_new', sortKey: 'a1', contentMd: 'Consolidated x_new', revision: 4 });
    const y = makeBlock({ id: 'y', sortKey: 'a1b', contentMd: 'Follows x', revision: 5 });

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

    await renderWith([p0, r1, c1], null);
    await renderWith([p0, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'r1', reason: 'Corrected' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    await renderWith([p0, x, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: 'p0', block: x }],
    });

    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    await renderWith([p0, xNew, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [{ type: 'replace', retractedBlockId: 'x', replacement: xNew }],
    });

    await renderWith([p0, xNew, y, c1], {
      lectureId: 'lec_1',
      revision: 5,
      mutations: [{ type: 'insert', afterBlockId: 'x', block: y }],
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0', 'x_new', 'y', 'c1']);
    expect(container.querySelector('[data-block-id="x"]')).toBeNull();
  });

  it('handles update(x_new) and retract(x_new) targeting a replaced deferred insert(x)', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Retracting r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a2', contentMd: 'Tail block' });
    const x1 = makeBlock({ id: 'x1', sortKey: 'a1', contentMd: 'Draft x1', revision: 3 });
    const x1New = makeBlock({ id: 'x1_new', sortKey: 'a1', contentMd: 'Replaced x1_new v1', revision: 4 });
    const x1NewV2 = makeBlock({ id: 'x1_new', sortKey: 'a1', contentMd: 'Replaced x1_new v2', revision: 5 });
    const x2 = makeBlock({ id: 'x2', sortKey: 'a1', contentMd: 'Draft x2', revision: 6 });
    const x2New = makeBlock({ id: 'x2_new', sortKey: 'a1', contentMd: 'Replaced x2_new', revision: 7 });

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

    await renderWith([p0, r1, c1], null);
    await renderWith([p0, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'r1', reason: 'Corrected' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    // Queue x1, replace x1 -> x1_new, update x1_new -> v2, AND queue x2 -> replace x2 -> x2_new -> retract x2_new
    await renderWith([p0, x1, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: 'p0', block: x1 }],
    });
    await renderWith([p0, x1New, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [{ type: 'replace', retractedBlockId: 'x1', replacement: x1New }],
    });
    await renderWith([p0, x1NewV2, c1], {
      lectureId: 'lec_1',
      revision: 5,
      mutations: [{ type: 'update', block: x1NewV2 }],
    });
    await renderWith([p0, x1NewV2, x2, c1], {
      lectureId: 'lec_1',
      revision: 6,
      mutations: [{ type: 'insert', afterBlockId: 'x1_new', block: x2 }],
    });
    await renderWith([p0, x1NewV2, x2New, c1], {
      lectureId: 'lec_1',
      revision: 7,
      mutations: [{ type: 'replace', retractedBlockId: 'x2', replacement: x2New }],
    });
    await renderWith([p0, x1NewV2, c1], {
      lectureId: 'lec_1',
      revision: 8,
      mutations: [{ type: 'retract', blockId: 'x2_new', reason: 'Cancelled' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0', 'x1_new', 'c1']);
    expect(container.querySelector('[data-block-id="x1_new"]')?.textContent).toContain('Replaced x1_new v2');
  });

  it('S10: same-batch replace(x -> x_new) after CodeBlockNode portal insert replaces deferred x in place', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a3', contentMd: 'Tail block' });
    const cb1 = makeBlock({ id: 'cb1', sortKey: 'a1', type: 'code', codeLang: 'cpp', contentMd: 'int a = 1;', revision: 2 });
    const x = makeBlock({ id: 'x', sortKey: 'a2', contentMd: 'Draft x behind cb1', revision: 2 });
    const xNew = makeBlock({ id: 'x_new', sortKey: 'a2', contentMd: 'Replaced x_new', revision: 2 });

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

    await renderWith([p0, c1], null);
    await renderWith([p0, cb1, xNew, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [
        { type: 'insert', afterBlockId: 'p0', block: cb1 },
        { type: 'insert', afterBlockId: 'cb1', block: x },
        { type: 'replace', retractedBlockId: 'x', replacement: xNew },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(100);
      await Promise.resolve();
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0', 'cb1', 'x_new', 'c1']);
    expect(container.querySelector('[data-block-id="x"]')).toBeNull();
  });

  it('preserves .vn-strike-layer on retracting r2 when same-type paragraph r1_new is inserted above r2', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Draft 1' });
    const r2 = makeBlock({ id: 'r2', sortKey: 'a2', contentMd: 'Draft 2 to retract' });
    const r1New = makeBlock({ id: 'r1_new', sortKey: 'a1', contentMd: 'Replacement paragraph line 1', revision: 2 });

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

    await renderWith([p0, r1, r2], null);
    await renderWith([p0, r1New], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [
        { type: 'replace', retractedBlockId: 'r1', replacement: r1New },
        { type: 'retract', blockId: 'r2', reason: 'Merged' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(1050);
    });
    expect(container.querySelectorAll('[data-block-id="r1_new"] .vn-strike-bar')).toHaveLength(0);
    expect(container.querySelectorAll('[data-block-id="r2"] .vn-strike-layer')).toHaveLength(1);
    expect(container.querySelectorAll('[data-block-id="r2"] .vn-strike-bar').length).toBeGreaterThanOrEqual(1);
  });

  it('preserves .vn-strike-layer on retracting CodeBlockNode c2 when CodeBlockNode c1_new is inserted above c2', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a1', type: 'code', codeLang: 'cpp', contentMd: 'int a = 1;' });
    const c2 = makeBlock({ id: 'c2', sortKey: 'a2', type: 'code', codeLang: 'cpp', contentMd: 'int b = 2;' });
    const c1New = makeBlock({ id: 'c1_new', sortKey: 'a1', type: 'code', codeLang: 'cpp', contentMd: 'int a = 42;', revision: 2 });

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

    await renderWith([p0, c1, c2], null);
    await renderWith([p0, c1New], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [
        { type: 'replace', retractedBlockId: 'c1', replacement: c1New },
        { type: 'retract', blockId: 'c2', reason: 'Merged' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(1050);
      await Promise.resolve();
    });
    expect(container.querySelectorAll('[data-block-id="c1_new"] .vn-strike-bar')).toHaveLength(0);
    expect(container.querySelectorAll('[data-block-id="c2"] .vn-strike-layer')).toHaveLength(1);
    expect(container.querySelectorAll('[data-block-id="c2"] .vn-strike-bar').length).toBeGreaterThanOrEqual(1);
  });

  it('React NodeViews (CodeBlock, MathBlock, Callout, AudioBookmark) return false from update() when blockId changes', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const blocks: NoteBlock[] = [
      makeBlock({ id: 'cb_1', sortKey: 'a0', type: 'code', codeLang: 'cpp', contentMd: 'int a = 1;' }),
      makeBlock({ id: 'cb_2', sortKey: 'a1', type: 'code', codeLang: 'cpp', contentMd: 'int b = 2;' }),
      makeBlock({ id: 'mb_1', sortKey: 'a2', type: 'math', contentMd: 'x^2' }),
      makeBlock({ id: 'mb_2', sortKey: 'a3', type: 'math', contentMd: 'y^2' }),
      makeBlock({ id: 'co_1', sortKey: 'a4', type: 'callout', calloutKind: 'note', contentMd: 'Note 1' }),
      makeBlock({ id: 'co_2', sortKey: 'a5', type: 'callout', calloutKind: 'note', contentMd: 'Note 2' }),
      makeBlock({ id: 'ab_1', sortKey: 'a6', type: 'audio_bookmark', contentMd: 'Mark 1' }),
      makeBlock({ id: 'ab_2', sortKey: 'a7', type: 'audio_bookmark', contentMd: 'Mark 2' }),
    ];

    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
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

    const capturedEditor = setEditableSpy.mock.instances[0] as Editor;
    expect(capturedEditor).toBeDefined();

    for (let idx = 0; idx < blocks.length; idx += 2) {
      const node1 = capturedEditor.state.doc.child(idx);
      const node2 = capturedEditor.state.doc.child(idx + 1);
      let pos = 0;
      for (let i = 0; i < idx + 1; i++) pos += capturedEditor.state.doc.child(i).nodeSize;
      const dom2 = capturedEditor.view.nodeDOM(pos) as HTMLElement & {
        pmViewDesc?: { spec?: { update?: (node: unknown, outerDeco: unknown, innerDeco: unknown) => boolean } };
      };
      const specUpdate = dom2?.pmViewDesc?.spec?.update;
      expect(specUpdate, `idx=${idx}`).toBeDefined();
      expect(specUpdate!(node2, [], []), `idx=${idx} same blockId`).toBe(true);
      expect(specUpdate!(node1, [], []), `idx=${idx} different blockId`).toBe(false);
    }
  });

  it('E1f: cancelling a deferred insert via retract preserves its afterBlockId chain for dependent deferred inserts', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Retracting r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a3', contentMd: 'Tail c1' });
    const x = makeBlock({ id: 'x', sortKey: 'a1', contentMd: 'Cancelled x', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a2', contentMd: 'Dependent y after x', revision: 3 });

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

    await renderWith([p0, r1, c1], null);
    await renderWith([p0, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'r1', reason: 'Corrected' }],
    });

    // Advance into Phase 3 (800ms) so inserts are deferred
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    await renderWith([p0, y, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'p0', block: x },
        { type: 'insert', afterBlockId: 'x', block: y },
        { type: 'retract', blockId: 'x', reason: 'Cancelled' },
      ],
    });

    // Drain Phase 3 + deferred inserts
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0', 'y', 'c1']);
  });

  it('E1b: cancelling a chained-replaced deferred insert via retract preserves its afterBlockId chain for both x2 and x anchors', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Anchor p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Retracting r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a4', contentMd: 'Tail c1' });
    const x = makeBlock({ id: 'x', sortKey: 'a1', contentMd: 'Draft x', revision: 3 });
    const x1 = makeBlock({ id: 'x1', sortKey: 'a1', contentMd: 'Draft x1', revision: 3 });
    const x2 = makeBlock({ id: 'x2', sortKey: 'a1', contentMd: 'Draft x2', revision: 3 });
    const x2Updated = makeBlock({ id: 'x2', sortKey: 'a1', contentMd: 'Updated x2', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a2', contentMd: 'Dependent y after x2', revision: 3 });
    const z = makeBlock({ id: 'z', sortKey: 'a3', contentMd: 'Dependent z after y', revision: 3 });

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

    await renderWith([p0, r1, c1], null);
    await renderWith([p0, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'r1', reason: 'Corrected' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    await renderWith([p0, y, z, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'p0', block: x },
        { type: 'replace', retractedBlockId: 'x', replacement: x1 },
        { type: 'replace', retractedBlockId: 'x1', replacement: x2 },
        { type: 'insert', afterBlockId: 'x2', block: y },
        { type: 'insert', afterBlockId: 'y', block: z },
        { type: 'update', block: x2Updated },
        { type: 'retract', blockId: 'x2', reason: 'Cancelled' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0', 'y', 'z', 'c1']);

    // Also verify anchor referencing original replaced id `x` before retract(x2)
    const r2 = makeBlock({ id: 'r2', sortKey: 'a5', contentMd: 'Retracting r2', revision: 4 });
    const k = makeBlock({ id: 'k', sortKey: 'a1', contentMd: 'Draft k', revision: 5 });
    const k1 = makeBlock({ id: 'k1', sortKey: 'a1', contentMd: 'Draft k1', revision: 5 });
    const k2 = makeBlock({ id: 'k2', sortKey: 'a1', contentMd: 'Draft k2', revision: 5 });
    const w = makeBlock({ id: 'w', sortKey: 'a1b', contentMd: 'Dependent w after k', revision: 5 });

    await renderWith([p0, y, z, r2, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [{ type: 'insert', afterBlockId: 'z', block: r2 }],
    });
    await renderWith([p0, y, z, c1], {
      lectureId: 'lec_1',
      revision: 5,
      mutations: [{ type: 'retract', blockId: 'r2', reason: 'Corrected' }],
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([p0, w, y, z, c1], {
      lectureId: 'lec_1',
      revision: 6,
      mutations: [
        { type: 'insert', afterBlockId: 'p0', block: k },
        { type: 'replace', retractedBlockId: 'k', replacement: k1 },
        { type: 'replace', retractedBlockId: 'k1', replacement: k2 },
        { type: 'insert', afterBlockId: 'k', block: w },
        { type: 'update', block: { ...k2, contentMd: 'Updated k2' } },
        { type: 'retract', blockId: 'k2', reason: 'Cancelled' },
      ],
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0', 'w', 'y', 'z', 'c1']);
  });

  it('retracting a pending replacement or null-anchored deferred insert resolves dependent deferred inserts accurately', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const r1 = makeBlock({ id: 'r1', sortKey: 'a0', contentMd: 'First block r1' });
    const r1New = makeBlock({ id: 'r1_new', sortKey: 'a0', contentMd: 'Replacement r1_new', revision: 2 });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a2', contentMd: 'Tail c1' });
    const y = makeBlock({ id: 'y', sortKey: 'a1', contentMd: 'Dependent y after r1_new', revision: 3 });
    const tailNull = makeBlock({ id: 'tail_null', sortKey: 'a3', contentMd: 'Appended null-anchor', revision: 4 });
    const afterTail = makeBlock({ id: 'after_tail', sortKey: 'a4', contentMd: 'After tail_null', revision: 4 });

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

    await renderWith([r1, c1], null);
    await renderWith([r1New, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'r1', replacement: r1New }],
    });

    // Advance into Phase 3 (800ms)
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    await renderWith([y, c1, afterTail], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'r1_new', block: y },
        { type: 'retract', blockId: 'r1_new', reason: 'Cancelled replacement' },
        { type: 'insert', afterBlockId: null, block: tailNull },
        { type: 'insert', afterBlockId: 'tail_null', block: afterTail },
        { type: 'retract', blockId: 'tail_null', reason: 'Cancelled tail' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['y', 'c1', 'after_tail']);
  });

  it('E1g: cancelling pending replacement while preceding block is retracting resolves dependent insert to live predecessor or prepends', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Preceding p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Target r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a3', contentMd: 'Tail c1' });
    const r1New = makeBlock({ id: 'r1_new', sortKey: 'a1', contentMd: 'Replacement r1_new', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a2', contentMd: 'Dependent y after r1_new', revision: 4 });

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

    await renderWith([p0, r1, c1], null);

    // t=0ms: retract(p0)
    await renderWith([r1, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
    });

    // t=500ms: replace(r1 -> r1_new)
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    await renderWith([r1New, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'replace', retractedBlockId: 'r1', replacement: r1New }],
    });

    // t=800ms (while p0 is in Phase 3 collapse): insert(y after r1_new) + retract(r1_new)
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await renderWith([y, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [
        { type: 'insert', afterBlockId: 'r1_new', block: y },
        { type: 'retract', blockId: 'r1_new', reason: 'Cancelled replacement' },
      ],
    });

    // Drain all retract & insert phases
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['y', 'c1']);
  });

  it('E1h: cancelling pending replacement while preceding block is mid-replace anchors dependent insert to preceding replacement', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Preceding p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Target r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a3', contentMd: 'Tail c1' });
    const p0New = makeBlock({ id: 'p0_new', sortKey: 'a0', contentMd: 'Replacement p0_new', revision: 2 });
    const r1New = makeBlock({ id: 'r1_new', sortKey: 'a1', contentMd: 'Replacement r1_new', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a2', contentMd: 'Dependent y after r1_new', revision: 4 });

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

    await renderWith([p0, r1, c1], null);

    // t=0ms: replace(p0 -> p0_new)
    await renderWith([p0New, r1, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'p0', replacement: p0New }],
    });

    // t=20ms: replace(r1 -> r1_new)
    await act(async () => {
      vi.advanceTimersByTime(20);
    });
    await renderWith([p0New, r1New, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'replace', retractedBlockId: 'r1', replacement: r1New }],
    });

    // t=800ms (while p0 is in Phase 3 collapse): insert(y after r1_new) + retract(r1_new)
    await act(async () => {
      vi.advanceTimersByTime(780);
    });
    await renderWith([p0New, y, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [
        { type: 'insert', afterBlockId: 'r1_new', block: y },
        { type: 'retract', blockId: 'r1_new', reason: 'Cancelled replacement' },
      ],
    });

    // Drain all retract & insert phases
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0_new', 'y', 'c1']);
  });

  it('E1h deferred-insert variant: cancelling deferred insert whose afterBlockId is mid-replace preserves order after swap', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Preceding p0' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a3', contentMd: 'Tail c1' });
    const p0New = makeBlock({ id: 'p0_new', sortKey: 'a0', contentMd: 'Replacement p0_new', revision: 2 });
    const x = makeBlock({ id: 'x', sortKey: 'a1', contentMd: 'Deferred x after p0', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a2', contentMd: 'Dependent y after x', revision: 4 });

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

    await renderWith([p0, c1], null);
    await renderWith([p0New, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'p0', replacement: p0New }],
    });

    // t=800ms (during p0 Phase 3): insert(x after p0) is deferred, then insert(y after x) + retract(x)
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([p0New, x, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: 'p0', block: x }],
    });
    await renderWith([p0New, y, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [
        { type: 'insert', afterBlockId: 'x', block: y },
        { type: 'retract', blockId: 'x', reason: 'Cancelled deferred x' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0_new', 'y', 'c1']);
  });

  it('E1g deferred-insert variant: cancelling deferred insert whose afterBlockId is retracting preserves prepend/live anchor', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Preceding p0' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a3', contentMd: 'Tail c1' });
    const x = makeBlock({ id: 'x', sortKey: 'a1', contentMd: 'Deferred x after p0', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a2', contentMd: 'Dependent y after x', revision: 4 });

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

    await renderWith([p0, c1], null);
    await renderWith([c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Retracting p0' }],
    });

    // t=800ms (during p0 Phase 3): insert(x after p0) is deferred, then insert(y after x) + retract(x)
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([x, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'insert', afterBlockId: 'p0', block: x }],
    });
    await renderWith([y, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [
        { type: 'insert', afterBlockId: 'x', block: y },
        { type: 'retract', blockId: 'x', reason: 'Cancelled deferred x' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['y', 'c1']);
  });

  it('E1g non-zero index and reverse same-batch retract: skips retracting predecessor to live ancestor or prepends', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const a0 = makeBlock({ id: 'a0', sortKey: 'a0', contentMd: 'Live ancestor a0' });
    const p0 = makeBlock({ id: 'p0', sortKey: 'a1', contentMd: 'Retracting p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a2', contentMd: 'Target r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a4', contentMd: 'Tail c1' });
    const r1New = makeBlock({ id: 'r1_new', sortKey: 'a2', contentMd: 'Replacement r1_new', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a3', contentMd: 'Dependent y', revision: 4 });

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

    // Case A: non-zero index retract(p0) at 0ms -> replace(r1 -> r1_new) at 500ms -> [insert(y, r1_new), retract(r1_new)] at 800ms
    await renderWith([a0, p0, r1, c1], null);
    await renderWith([a0, r1, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    await renderWith([a0, r1New, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'replace', retractedBlockId: 'r1', replacement: r1New }],
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await renderWith([a0, y, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [
        { type: 'insert', afterBlockId: 'r1_new', block: y },
        { type: 'retract', blockId: 'r1_new', reason: 'Cancelled replacement' },
      ],
    });
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['a0', 'y', 'c1']);

    // Case B: reverse same-batch [insert(y2, afterBlockId: r2_new), retract(r2_new), retract(y)]
    const r2 = makeBlock({ id: 'r2', sortKey: 'a5', contentMd: 'Target r2', revision: 5 });
    const r2New = makeBlock({ id: 'r2_new', sortKey: 'a5', contentMd: 'Replacement r2_new', revision: 6 });
    const y2 = makeBlock({ id: 'y2', sortKey: 'a6', contentMd: 'Dependent y2', revision: 7 });

    await renderWith([a0, y, r2, c1], {
      lectureId: 'lec_1',
      revision: 5,
      mutations: [{ type: 'insert', afterBlockId: 'y', block: r2 }],
    });
    await renderWith([a0, y, r2New, c1], {
      lectureId: 'lec_1',
      revision: 6,
      mutations: [{ type: 'replace', retractedBlockId: 'r2', replacement: r2New }],
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([a0, y2, c1], {
      lectureId: 'lec_1',
      revision: 7,
      mutations: [
        { type: 'insert', afterBlockId: 'r2_new', block: y2 },
        { type: 'retract', blockId: 'r2_new', reason: 'Cancelled r2_new' },
        { type: 'retract', blockId: 'y', reason: 'Removed y in same batch' },
      ],
    });
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['a0', 'y2', 'c1']);
  });

  it('E1j: deferred insert x after replaced predecessor p0_new stays ahead of y anchored to retracted r1', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Preceding p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a2', contentMd: 'Target r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a4', contentMd: 'Tail c1' });
    const p0New = makeBlock({ id: 'p0_new', sortKey: 'a0', contentMd: 'Replacement p0_new', revision: 2 });
    const x = makeBlock({ id: 'x', sortKey: 'a1', contentMd: 'Sibling x after p0_new', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a3', contentMd: 'Sibling y after r1', revision: 3 });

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

    await renderWith([p0, r1, c1], null);

    // t=0ms: replace(p0 -> p0_new)
    await renderWith([p0New, r1, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'p0', replacement: p0New }],
    });

    // t=800ms (during p0 Phase 3 collapse): [insert(x, p0_new), insert(y, r1), retract(r1)]
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([p0New, x, y, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'p0_new', block: x },
        { type: 'insert', afterBlockId: 'r1', block: y },
        { type: 'retract', blockId: 'r1', reason: 'Removed r1' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0_new', 'x', 'y', 'c1']);
  });

  it('E1k: double prepend across retract(r1) and retract(r2) preserves [x, y, c1] order', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Preceding p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a1', contentMd: 'Target r1' });
    const r2 = makeBlock({ id: 'r2', sortKey: 'a3', contentMd: 'Target r2' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a5', contentMd: 'Tail c1' });
    const x = makeBlock({ id: 'x', sortKey: 'a2', contentMd: 'Prepended x', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a4', contentMd: 'Following y', revision: 3 });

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

    await renderWith([p0, r1, r2, c1], null);

    // t=0ms: retract(p0)
    await renderWith([r1, r2, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
    });

    // t=800ms (during p0 Phase 3 collapse): [insert(x, r1), retract(r1), insert(y, r2), retract(r2)]
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([x, y, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'r1', block: x },
        { type: 'retract', blockId: 'r1', reason: 'Removed r1' },
        { type: 'insert', afterBlockId: 'r2', block: y },
        { type: 'retract', blockId: 'r2', reason: 'Removed r2' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['x', 'y', 'c1']);
  });

  it('E1l: deferred insert x after live ancestor a0 stays ahead of y anchored to retracted r1', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const a0 = makeBlock({ id: 'a0', sortKey: 'a0', contentMd: 'Ancestor a0' });
    const p0 = makeBlock({ id: 'p0', sortKey: 'a1', contentMd: 'Retracting p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a3', contentMd: 'Target r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a5', contentMd: 'Tail c1' });
    const x = makeBlock({ id: 'x', sortKey: 'a2', contentMd: 'Sibling x after a0', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a4', contentMd: 'Sibling y after r1', revision: 3 });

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

    await renderWith([a0, p0, r1, c1], null);

    // t=0ms: retract(p0)
    await renderWith([a0, r1, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
    });

    // t=800ms (during p0 Phase 3 collapse): [insert(x, a0), insert(y, r1), retract(r1)]
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([a0, x, y, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'a0', block: x },
        { type: 'insert', afterBlockId: 'r1', block: y },
        { type: 'retract', blockId: 'r1', reason: 'Removed r1' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['a0', 'x', 'y', 'c1']);
  });

  it('E1j/E1k/E1l edge cases: transitive chain x1->x2->x3, replaced/cancelled deferred inserts, and E3b non-regression', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Preceding p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a5', contentMd: 'Target r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a9', contentMd: 'Tail c1' });
    const p0New = makeBlock({ id: 'p0_new', sortKey: 'a0', contentMd: 'Replacement p0_new', revision: 2 });
    const x1 = makeBlock({ id: 'x1', sortKey: 'a1', contentMd: 'Chain x1', revision: 3 });
    const x1New = makeBlock({ id: 'x1_new', sortKey: 'a1', contentMd: 'Replaced x1_new', revision: 3 });
    const x2 = makeBlock({ id: 'x2', sortKey: 'a2', contentMd: 'Chain x2', revision: 3 });
    const x3 = makeBlock({ id: 'x3', sortKey: 'a3', contentMd: 'Chain x3 (cancelled)', revision: 3 });
    const x4 = makeBlock({ id: 'x4', sortKey: 'a4', contentMd: 'Chain x4 after x3', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a6', contentMd: 'Sibling y after r1', revision: 3 });
    const e3a = makeBlock({ id: 'e3a', sortKey: 'a7', contentMd: 'Explicit E3b first', revision: 4 });
    const e3b = makeBlock({ id: 'e3b', sortKey: 'a8', contentMd: 'Explicit E3b second', revision: 4 });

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

    await renderWith([p0, r1, c1], null);
    await renderWith([p0New, r1, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'p0', replacement: p0New }],
    });

    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    // Transitive chain x1 -> x2 -> x3 -> x4 with replace(x1 -> x1_new) and retract(x3) before retract(r1)
    await renderWith([p0New, x1New, x2, x4, y, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'p0_new', block: x1 },
        { type: 'insert', afterBlockId: 'x1', block: x2 },
        { type: 'insert', afterBlockId: 'x2', block: x3 },
        { type: 'insert', afterBlockId: 'x3', block: x4 },
        { type: 'replace', retractedBlockId: 'x1', replacement: x1New },
        { type: 'retract', blockId: 'x3', reason: 'Cancelled x3' },
        { type: 'insert', afterBlockId: 'r1', block: y },
        { type: 'retract', blockId: 'r1', reason: 'Removed r1' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0_new', 'x1_new', 'x2', 'x4', 'y', 'c1']);

    // Verify E3b explicit same-afterBlockId pair without retraction remap still yields [e3b, e3a]
    await renderWith([p0New, x1New, x2, x4, y, e3b, e3a, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [
        { type: 'insert', afterBlockId: 'y', block: e3a },
        { type: 'insert', afterBlockId: 'y', block: e3b },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0_new', 'x1_new', 'x2', 'x4', 'y', 'e3b', 'e3a', 'c1']);
  });

  it('E1j/E1k/E1l extra edge cases: pendingRep retract with prior deferred x, cancelled insert after retracted r1, and y-before-x batch', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Preceding p0' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a2', contentMd: 'Target r1' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a6', contentMd: 'Tail c1' });
    const p0New = makeBlock({ id: 'p0_new', sortKey: 'a0', contentMd: 'Replacement p0_new', revision: 2 });
    const r1New = makeBlock({ id: 'r1_new', sortKey: 'a2', contentMd: 'Replacement r1_new', revision: 3 });
    const x = makeBlock({ id: 'x', sortKey: 'a1', contentMd: 'Deferred x after p0_new', revision: 4 });
    const z = makeBlock({ id: 'z', sortKey: 'a3', contentMd: 'Cancelled z after r1_new', revision: 4 });
    const w = makeBlock({ id: 'w', sortKey: 'a4', contentMd: 'Dependent w after z', revision: 4 });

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

    // Case 1: pendingRep retract(r1_new) with prior deferred x + cancelled z after r1_new -> w after z
    await renderWith([p0, r1, c1], null);
    await renderWith([p0New, r1, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'p0', replacement: p0New }],
    });
    await act(async () => {
      vi.advanceTimersByTime(20);
    });
    await renderWith([p0New, r1New, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'replace', retractedBlockId: 'r1', replacement: r1New }],
    });
    await act(async () => {
      vi.advanceTimersByTime(780);
    });
    await renderWith([p0New, x, w, c1], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [
        { type: 'insert', afterBlockId: 'p0_new', block: x },
        { type: 'retract', blockId: 'r1_new', reason: 'Cancelled r1_new' },
        { type: 'insert', afterBlockId: 'r1_new', block: z },
        { type: 'retract', blockId: 'z', reason: 'Cancelled z' },
        { type: 'insert', afterBlockId: 'z', block: w },
      ],
    });
    await act(async () => {
      vi.advanceTimersByTime(2200);
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0_new', 'x', 'w', 'c1']);

    // Case 2: y-before-x batch [insert(y2, r2), insert(x2, w), retract(r2)] during retract(x)
    const r2 = makeBlock({ id: 'r2', sortKey: 'a7', contentMd: 'Target r2', revision: 5 });
    const x2 = makeBlock({ id: 'x2', sortKey: 'a6', contentMd: 'Inserted x2 after w', revision: 6 });
    const y2 = makeBlock({ id: 'y2', sortKey: 'a8', contentMd: 'Inserted y2 after r2', revision: 6 });

    await renderWith([p0New, x, w, r2, c1], {
      lectureId: 'lec_1',
      revision: 5,
      mutations: [{ type: 'insert', afterBlockId: 'w', block: r2 }],
    });
    await renderWith([p0New, w, r2, c1], {
      lectureId: 'lec_1',
      revision: 6,
      mutations: [{ type: 'retract', blockId: 'x', reason: 'Trigger Phase 3' }],
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([p0New, w, x2, y2, c1], {
      lectureId: 'lec_1',
      revision: 7,
      mutations: [
        { type: 'insert', afterBlockId: 'r2', block: y2 },
        { type: 'insert', afterBlockId: 'w', block: x2 },
        { type: 'retract', blockId: 'r2', reason: 'Removed r2' },
      ],
    });
    await act(async () => {
      vi.advanceTimersByTime(2200);
    });
    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['p0_new', 'w', 'x2', 'y2', 'c1']);
  });

  it('Adv_NEW_null_tail_cancel_r1_with_z: cancelled null-tail deferred r1 preserves y ahead of sibling z', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Retracting p0' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a1', contentMd: 'Live c1' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a2', contentMd: 'Cancelled r1', revision: 3 });
    const z = makeBlock({ id: 'z', sortKey: 'a4', contentMd: 'Null-tail sibling z', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a3', contentMd: 'Dependent y after r1', revision: 3 });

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

    await renderWith([p0, c1], null);
    await renderWith([c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([c1, y, z], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: null, block: r1 },
        { type: 'insert', afterBlockId: null, block: z },
        { type: 'insert', afterBlockId: 'r1', block: y },
        { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['c1', 'y', 'z']);
  });

  it('Adv_NEW_same_anchor_cancel_r1_with_z: cancelled deferred r1 after live a0 preserves z ahead of y', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const a0 = makeBlock({ id: 'a0', sortKey: 'a0', contentMd: 'Live anchor a0' });
    const p0 = makeBlock({ id: 'p0', sortKey: 'a1', contentMd: 'Retracting p0' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a5', contentMd: 'Tail c1' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a3', contentMd: 'Cancelled r1', revision: 3 });
    const z = makeBlock({ id: 'z', sortKey: 'a2', contentMd: 'Sibling z after a0', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a4', contentMd: 'Dependent y after r1', revision: 3 });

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

    await renderWith([a0, p0, c1], null);
    await renderWith([a0, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([a0, z, y, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'a0', block: r1 },
        { type: 'insert', afterBlockId: 'a0', block: z },
        { type: 'insert', afterBlockId: 'r1', block: y },
        { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['a0', 'z', 'y', 'c1']);
  });

  it('Adv_NEW_mid_chain_cancel_r1_with_z: cancelled deferred r1 in chain after x1 preserves z ahead of y', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const a0 = makeBlock({ id: 'a0', sortKey: 'a0', contentMd: 'Live anchor a0' });
    const p0 = makeBlock({ id: 'p0', sortKey: 'a1', contentMd: 'Retracting p0' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a6', contentMd: 'Tail c1' });
    const x1 = makeBlock({ id: 'x1', sortKey: 'a2', contentMd: 'Chain x1 after a0', revision: 3 });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a4', contentMd: 'Cancelled r1 after x1', revision: 3 });
    const z = makeBlock({ id: 'z', sortKey: 'a3', contentMd: 'Sibling z after x1', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a5', contentMd: 'Dependent y after r1', revision: 3 });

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

    await renderWith([a0, p0, c1], null);
    await renderWith([a0, c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([a0, x1, z, y, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'a0', block: x1 },
        { type: 'insert', afterBlockId: 'x1', block: r1 },
        { type: 'insert', afterBlockId: 'x1', block: z },
        { type: 'insert', afterBlockId: 'r1', block: y },
        { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['a0', 'x1', 'z', 'y', 'c1']);
  });

  it('Adv_NEW_prepend_cancel_r1_with_z: cancelled prepended deferred r1 after retracted p0 preserves z ahead of y', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const p0 = makeBlock({ id: 'p0', sortKey: 'a0', contentMd: 'Retracting p0' });
    const c1 = makeBlock({ id: 'c1', sortKey: 'a4', contentMd: 'Tail c1' });
    const r1 = makeBlock({ id: 'r1', sortKey: 'a2', contentMd: 'Cancelled r1', revision: 3 });
    const z = makeBlock({ id: 'z', sortKey: 'a1', contentMd: 'Sibling z prepended', revision: 3 });
    const y = makeBlock({ id: 'y', sortKey: 'a3', contentMd: 'Dependent y after r1', revision: 3 });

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

    await renderWith([p0, c1], null);
    await renderWith([c1], {
      lectureId: 'lec_1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await renderWith([z, y, c1], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        { type: 'insert', afterBlockId: 'p0', block: r1 },
        { type: 'insert', afterBlockId: 'p0', block: z },
        { type: 'insert', afterBlockId: 'r1', block: y },
        { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    expect(
      Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    ).toEqual(['z', 'y', 'c1']);
  });

  it('cancelled deferred insert edge cases: y1->y2 chain before z, later retract(c1), earlier null-tail x0, empty doc, and z->z2 chain', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderWith = async (
      lectureId: string,
      blocks: NoteBlock[],
      pendingPatch: ApplyPatchOpsPayload | null,
    ) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId={lectureId}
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
              void renderWith(lectureId, blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    // Edge 1: y1->y2 chain queued BEFORE z after cancelled r1 -> ['a0', 'z', 'y1', 'y2', 'c1']
    {
      const a0 = makeBlock({ id: 'a0', lectureId: 'lec_e1', sortKey: 'a0', contentMd: 'a0' });
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_e1', sortKey: 'a1', contentMd: 'p0' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_e1', sortKey: 'a9', contentMd: 'c1' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_e1', sortKey: 'a3', contentMd: 'r1', revision: 3 });
      const y1 = makeBlock({ id: 'y1', lectureId: 'lec_e1', sortKey: 'a4', contentMd: 'y1', revision: 3 });
      const y2 = makeBlock({ id: 'y2', lectureId: 'lec_e1', sortKey: 'a5', contentMd: 'y2', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_e1', sortKey: 'a2', contentMd: 'z', revision: 3 });

      await renderWith('lec_e1', [a0, p0, c1], null);
      await renderWith('lec_e1', [a0, c1], {
        lectureId: 'lec_e1',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_e1', [a0, z, y1, y2, c1], {
        lectureId: 'lec_e1',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: 'a0', block: r1 },
          { type: 'insert', afterBlockId: 'r1', block: y1 },
          { type: 'insert', afterBlockId: 'y1', block: y2 },
          { type: 'insert', afterBlockId: 'a0', block: z },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(
        Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual(['a0', 'z', 'y1', 'y2', 'c1']);
    }

    // Edge 2: null-tail cancel r1 with z AND retract(c1) in same batch -> ['y', 'z']
    {
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_e2', sortKey: 'a0', contentMd: 'p0' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_e2', sortKey: 'a1', contentMd: 'c1' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_e2', sortKey: 'a2', contentMd: 'r1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_e2', sortKey: 'a4', contentMd: 'z', revision: 3 });
      const y = makeBlock({ id: 'y', lectureId: 'lec_e2', sortKey: 'a3', contentMd: 'y', revision: 3 });

      await renderWith('lec_e2', [p0, c1], null);
      await renderWith('lec_e2', [c1], {
        lectureId: 'lec_e2',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_e2', [y, z], {
        lectureId: 'lec_e2',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: null, block: r1 },
          { type: 'insert', afterBlockId: null, block: z },
          { type: 'insert', afterBlockId: 'r1', block: y },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
          { type: 'retract', blockId: 'c1', reason: 'Removed c1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2600);
      });
      expect(
        Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual(['y', 'z']);
    }

    // Edge 3: earlier null-tail sibling x0 before r1 -> ['c1', 'x0', 'y', 'z']
    {
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_e3', sortKey: 'a0', contentMd: 'p0' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_e3', sortKey: 'a1', contentMd: 'c1' });
      const x0 = makeBlock({ id: 'x0', lectureId: 'lec_e3', sortKey: 'a2', contentMd: 'x0', revision: 3 });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_e3', sortKey: 'a3', contentMd: 'r1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_e3', sortKey: 'a5', contentMd: 'z', revision: 3 });
      const y = makeBlock({ id: 'y', lectureId: 'lec_e3', sortKey: 'a4', contentMd: 'y', revision: 3 });

      await renderWith('lec_e3', [p0, c1], null);
      await renderWith('lec_e3', [c1], {
        lectureId: 'lec_e3',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_e3', [c1, x0, y, z], {
        lectureId: 'lec_e3',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: null, block: x0 },
          { type: 'insert', afterBlockId: null, block: r1 },
          { type: 'insert', afterBlockId: null, block: z },
          { type: 'insert', afterBlockId: 'r1', block: y },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(
        Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual(['c1', 'x0', 'y', 'z']);
    }

    // Edge 4: empty doc after retract(p0) with null-tail r1 + z + y -> ['y', 'z']
    {
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_e4', sortKey: 'a0', contentMd: 'p0' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_e4', sortKey: 'a1', contentMd: 'r1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_e4', sortKey: 'a3', contentMd: 'z', revision: 3 });
      const y = makeBlock({ id: 'y', lectureId: 'lec_e4', sortKey: 'a2', contentMd: 'y', revision: 3 });

      await renderWith('lec_e4', [p0], null);
      await renderWith('lec_e4', [], {
        lectureId: 'lec_e4',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed only block' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_e4', [y, z], {
        lectureId: 'lec_e4',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: null, block: r1 },
          { type: 'insert', afterBlockId: null, block: z },
          { type: 'insert', afterBlockId: 'r1', block: y },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(
        Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual(['y', 'z']);
    }

    // Edge 5: z->z2 chain with y after z2 AND y before z2 -> ['a0', 'z', 'z2', 'y', 'c1']
    {
      const a0 = makeBlock({ id: 'a0', lectureId: 'lec_e5', sortKey: 'a0', contentMd: 'a0' });
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_e5', sortKey: 'a1', contentMd: 'p0' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_e5', sortKey: 'a9', contentMd: 'c1' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_e5', sortKey: 'a4', contentMd: 'r1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_e5', sortKey: 'a2', contentMd: 'z', revision: 3 });
      const z2 = makeBlock({ id: 'z2', lectureId: 'lec_e5', sortKey: 'a3', contentMd: 'z2', revision: 3 });
      const y = makeBlock({ id: 'y', lectureId: 'lec_e5', sortKey: 'a5', contentMd: 'y', revision: 3 });

      await renderWith('lec_e5', [a0, p0, c1], null);
      await renderWith('lec_e5', [a0, c1], {
        lectureId: 'lec_e5',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_e5', [a0, z, z2, y, c1], {
        lectureId: 'lec_e5',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: 'a0', block: r1 },
          { type: 'insert', afterBlockId: 'a0', block: z },
          { type: 'insert', afterBlockId: 'r1', block: y },
          { type: 'insert', afterBlockId: 'z', block: z2 },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(
        Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ).toEqual(['a0', 'z', 'z2', 'y', 'c1']);
    }
  });

  it('Adv_BUG_y1_before_z_and_y2_after_z_same_anchor + chained cancel + null-tail + live-doc + prepend interleaved sibling ordering', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderWith = async (
      lectureId: string,
      blocks: NoteBlock[],
      pendingPatch: ApplyPatchOpsPayload | null,
    ) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId={lectureId}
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
              void renderWith(lectureId, blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    const getDomIds = () =>
      Array.from(container!.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      );

    // 1. Adv_BUG_y1_before_z_and_y2_after_z_same_anchor -> ['a0', 'z', 'y2', 'y1', 'c1']
    {
      const a0 = makeBlock({ id: 'a0', lectureId: 'lec_bug1', sortKey: 'a0', contentMd: 'a0' });
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_bug1', sortKey: 'a1', contentMd: 'p0' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_bug1', sortKey: 'a9', contentMd: 'c1' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_bug1', sortKey: 'a3', contentMd: 'r1', revision: 3 });
      const y1 = makeBlock({ id: 'y1', lectureId: 'lec_bug1', sortKey: 'a5', contentMd: 'y1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_bug1', sortKey: 'a2', contentMd: 'z', revision: 3 });
      const y2 = makeBlock({ id: 'y2', lectureId: 'lec_bug1', sortKey: 'a4', contentMd: 'y2', revision: 3 });

      await renderWith('lec_bug1', [a0, p0, c1], null);
      await renderWith('lec_bug1', [a0, c1], {
        lectureId: 'lec_bug1',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_bug1', [a0, z, y2, y1, c1], {
        lectureId: 'lec_bug1',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: 'a0', block: r1 },
          { type: 'insert', afterBlockId: 'r1', block: y1 },
          { type: 'insert', afterBlockId: 'a0', block: z },
          { type: 'insert', afterBlockId: 'r1', block: y2 },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(getDomIds()).toEqual(['a0', 'z', 'y2', 'y1', 'c1']);
    }

    // 2. Adv_BUG_chained_cancel_r1_then_z_then_y2_cancel_r2 -> ['a0', 'z', 'y2', 'y1', 'c1']
    {
      const a0 = makeBlock({ id: 'a0', lectureId: 'lec_bug2', sortKey: 'a0', contentMd: 'a0' });
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_bug2', sortKey: 'a1', contentMd: 'p0' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_bug2', sortKey: 'a9', contentMd: 'c1' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_bug2', sortKey: 'a4', contentMd: 'r1', revision: 3 });
      const r2 = makeBlock({ id: 'r2', lectureId: 'lec_bug2', sortKey: 'a3', contentMd: 'r2', revision: 3 });
      const y1 = makeBlock({ id: 'y1', lectureId: 'lec_bug2', sortKey: 'a6', contentMd: 'y1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_bug2', sortKey: 'a2', contentMd: 'z', revision: 3 });
      const y2 = makeBlock({ id: 'y2', lectureId: 'lec_bug2', sortKey: 'a5', contentMd: 'y2', revision: 3 });

      await renderWith('lec_bug2', [a0, p0, c1], null);
      await renderWith('lec_bug2', [a0, c1], {
        lectureId: 'lec_bug2',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_bug2', [a0, z, y2, y1, c1], {
        lectureId: 'lec_bug2',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: 'a0', block: r1 },
          { type: 'insert', afterBlockId: 'a0', block: r2 },
          { type: 'insert', afterBlockId: 'r1', block: y1 },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
          { type: 'insert', afterBlockId: 'a0', block: z },
          { type: 'insert', afterBlockId: 'r2', block: y2 },
          { type: 'retract', blockId: 'r2', reason: 'Cancelled r2' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(getDomIds()).toEqual(['a0', 'z', 'y2', 'y1', 'c1']);
    }

    // 3. Adv_BUG_null_tail_y1_before_z_on_c1_and_y2 -> ['c1', 'z', 'y2', 'y1']
    {
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_bug3', sortKey: 'a0', contentMd: 'p0' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_bug3', sortKey: 'a1', contentMd: 'c1' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_bug3', sortKey: 'a3', contentMd: 'r1', revision: 3 });
      const y1 = makeBlock({ id: 'y1', lectureId: 'lec_bug3', sortKey: 'a5', contentMd: 'y1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_bug3', sortKey: 'a2', contentMd: 'z', revision: 3 });
      const y2 = makeBlock({ id: 'y2', lectureId: 'lec_bug3', sortKey: 'a4', contentMd: 'y2', revision: 3 });

      await renderWith('lec_bug3', [p0, c1], null);
      await renderWith('lec_bug3', [c1], {
        lectureId: 'lec_bug3',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_bug3', [c1, z, y2, y1], {
        lectureId: 'lec_bug3',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: null, block: r1 },
          { type: 'insert', afterBlockId: 'r1', block: y1 },
          { type: 'insert', afterBlockId: 'c1', block: z },
          { type: 'insert', afterBlockId: 'r1', block: y2 },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(getDomIds()).toEqual(['c1', 'z', 'y2', 'y1']);
    }

    // 4. Live-doc retract(r1) interleaved: ['a0', 'p0', 'r1', 'c1'] -> retract(p0) -> [y1(r1), z(a0), y2(r1), retract(r1)] -> ['a0', 'z', 'y2', 'y1', 'c1']
    {
      const a0 = makeBlock({ id: 'a0', lectureId: 'lec_bug4', sortKey: 'a0', contentMd: 'a0' });
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_bug4', sortKey: 'a1', contentMd: 'p0' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_bug4', sortKey: 'a3', contentMd: 'r1' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_bug4', sortKey: 'a9', contentMd: 'c1' });
      const y1 = makeBlock({ id: 'y1', lectureId: 'lec_bug4', sortKey: 'a5', contentMd: 'y1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_bug4', sortKey: 'a2', contentMd: 'z', revision: 3 });
      const y2 = makeBlock({ id: 'y2', lectureId: 'lec_bug4', sortKey: 'a4', contentMd: 'y2', revision: 3 });

      await renderWith('lec_bug4', [a0, p0, r1, c1], null);
      await renderWith('lec_bug4', [a0, r1, c1], {
        lectureId: 'lec_bug4',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_bug4', [a0, z, y2, y1, c1], {
        lectureId: 'lec_bug4',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: 'r1', block: y1 },
          { type: 'insert', afterBlockId: 'a0', block: z },
          { type: 'insert', afterBlockId: 'r1', block: y2 },
          { type: 'retract', blockId: 'r1', reason: 'Removed live r1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(getDomIds()).toEqual(['a0', 'z', 'y2', 'y1', 'c1']);
    }

    // 5. Prepend-at-head interleaved (cancelled deferred r1): ['p0', 'c1'] -> retract(p0) -> [r1(p0), y1(r1), z(p0), y2(r1), retract(r1)] -> ['z', 'y2', 'y1', 'c1']
    {
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_bug5', sortKey: 'a0', contentMd: 'p0' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_bug5', sortKey: 'a9', contentMd: 'c1' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_bug5', sortKey: 'a2', contentMd: 'r1', revision: 3 });
      const y1 = makeBlock({ id: 'y1', lectureId: 'lec_bug5', sortKey: 'a4', contentMd: 'y1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_bug5', sortKey: 'a1', contentMd: 'z', revision: 3 });
      const y2 = makeBlock({ id: 'y2', lectureId: 'lec_bug5', sortKey: 'a3', contentMd: 'y2', revision: 3 });

      await renderWith('lec_bug5', [p0, c1], null);
      await renderWith('lec_bug5', [c1], {
        lectureId: 'lec_bug5',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_bug5', [z, y2, y1, c1], {
        lectureId: 'lec_bug5',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: 'p0', block: r1 },
          { type: 'insert', afterBlockId: 'r1', block: y1 },
          { type: 'insert', afterBlockId: 'p0', block: z },
          { type: 'insert', afterBlockId: 'r1', block: y2 },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(getDomIds()).toEqual(['z', 'y2', 'y1', 'c1']);
    }

    // 6. Live-doc head retract(r1) interleaved: ['p0', 'r1', 'c1'] -> retract(p0) -> [y1(r1), z(p0), y2(r1), retract(r1)] -> ['z', 'y2', 'y1', 'c1']
    {
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_bug6', sortKey: 'a0', contentMd: 'p0' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_bug6', sortKey: 'a2', contentMd: 'r1' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_bug6', sortKey: 'a9', contentMd: 'c1' });
      const y1 = makeBlock({ id: 'y1', lectureId: 'lec_bug6', sortKey: 'a4', contentMd: 'y1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_bug6', sortKey: 'a1', contentMd: 'z', revision: 3 });
      const y2 = makeBlock({ id: 'y2', lectureId: 'lec_bug6', sortKey: 'a3', contentMd: 'y2', revision: 3 });

      await renderWith('lec_bug6', [p0, r1, c1], null);
      await renderWith('lec_bug6', [r1, c1], {
        lectureId: 'lec_bug6',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_bug6', [z, y2, y1, c1], {
        lectureId: 'lec_bug6',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: 'r1', block: y1 },
          { type: 'insert', afterBlockId: 'p0', block: z },
          { type: 'insert', afterBlockId: 'r1', block: y2 },
          { type: 'retract', blockId: 'r1', reason: 'Removed live head r1' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(getDomIds()).toEqual(['z', 'y2', 'y1', 'c1']);
    }

    // 7. Rewritten anchor a0 later retracted in same batch -> ['z', 'y2', 'y1', 'c1']
    {
      const a0 = makeBlock({ id: 'a0', lectureId: 'lec_bug7', sortKey: 'a0', contentMd: 'a0' });
      const p0 = makeBlock({ id: 'p0', lectureId: 'lec_bug7', sortKey: 'a1', contentMd: 'p0' });
      const c1 = makeBlock({ id: 'c1', lectureId: 'lec_bug7', sortKey: 'a9', contentMd: 'c1' });
      const r1 = makeBlock({ id: 'r1', lectureId: 'lec_bug7', sortKey: 'a3', contentMd: 'r1', revision: 3 });
      const y1 = makeBlock({ id: 'y1', lectureId: 'lec_bug7', sortKey: 'a5', contentMd: 'y1', revision: 3 });
      const z = makeBlock({ id: 'z', lectureId: 'lec_bug7', sortKey: 'a2', contentMd: 'z', revision: 3 });
      const y2 = makeBlock({ id: 'y2', lectureId: 'lec_bug7', sortKey: 'a4', contentMd: 'y2', revision: 3 });

      await renderWith('lec_bug7', [a0, p0, c1], null);
      await renderWith('lec_bug7', [a0, c1], {
        lectureId: 'lec_bug7',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      await renderWith('lec_bug7', [z, y2, y1, c1], {
        lectureId: 'lec_bug7',
        revision: 3,
        mutations: [
          { type: 'insert', afterBlockId: 'a0', block: r1 },
          { type: 'insert', afterBlockId: 'r1', block: y1 },
          { type: 'insert', afterBlockId: 'a0', block: z },
          { type: 'insert', afterBlockId: 'r1', block: y2 },
          { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
          { type: 'retract', blockId: 'a0', reason: 'Also removed a0' },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(2600);
      });
      expect(getDomIds()).toEqual(['z', 'y2', 'y1', 'c1']);
    }
  });

  it('reports onVisualBlocksChange(true) while sole block is retracting and transitions to false only after collapse commits', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const events: Array<{ lectureId: string | null; hasBlocks: boolean }> = [];
    const p0 = makeBlock({ id: 'p0', lectureId: 'lec_v', contentMd: 'Sole block' });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_v"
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
            onVisualBlocksChange={(lecId, hasBlocks) => {
              events.push({ lectureId: lecId, hasBlocks });
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([p0], null);
    expect(events.at(-1)).toEqual({ lectureId: 'lec_v', hasBlocks: true });

    await renderWith([], {
      lectureId: 'lec_v',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(events.at(-1)).toEqual({ lectureId: 'lec_v', hasBlocks: true });
    expect(container.querySelectorAll('[data-block-id="p0"] .vn-strike-layer')).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(950);
    });
    expect(events.at(-1)).toEqual({ lectureId: 'lec_v', hasBlocks: false });
    expect(container.querySelectorAll('[data-block-id]')).toHaveLength(0);
  });

  it('flushes deferred IME composition edit after compositionend when onUpdate ran while view.composing was true', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const b1 = makeBlock({ id: 'b_ime', lectureId: 'lec_ime', contentMd: 'Start' });
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_ime"
          revision={1}
          hydrateGeneration={1}
          blocks={[b1]}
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
    const view = capturedEditor!.view;

    // Simulate Chromium/ProseMirror order: transaction fires while view.composing is still true
    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      view.dispatch(capturedEditor!.state.tr.insertText(' đường đi', 6));
      vi.advanceTimersByTime(350);
    });
    expect(onEditBlock).not.toHaveBeenCalled();

    // Composition finishes and compositionend fires with view.composing === false
    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
      vi.advanceTimersByTime(350);
    });
    expect(onEditBlock).toHaveBeenCalledTimes(1);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_ime',
        blockId: 'b_ime',
        contentMd: 'Start đường đi',
      }),
    );
  });

  it('emits UserEditBlock for both b1 and b2 on rapid cross-block normal edits within 50ms', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_rapid', sortKey: 'a0', contentMd: 'One' });
    const b2 = makeBlock({ id: 'b2', lectureId: 'lec_rapid', sortKey: 'a1', contentMd: 'Two' });
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_rapid"
          revision={1}
          hydrateGeneration={1}
          blocks={[b1, b2]}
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
    const view = capturedEditor!.view;

    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      capturedEditor!.commands.setTextSelection(b1End);
      view.dispatch(capturedEditor!.state.tr.insertText(' alpha', b1End));
      vi.advanceTimersByTime(40);
      const b2End = capturedEditor!.state.doc.content.size - 1;
      capturedEditor!.commands.setTextSelection(b2End);
      view.dispatch(capturedEditor!.state.tr.insertText(' beta', b2End));
      vi.advanceTimersByTime(350);
    });

    expect(onEditBlock).toHaveBeenCalledTimes(2);
    expect(onEditBlock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        lectureId: 'lec_rapid',
        blockId: 'b1',
        contentMd: 'One alpha',
      }),
    );
    expect(onEditBlock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        lectureId: 'lec_rapid',
        blockId: 'b2',
        contentMd: 'Two beta',
      }),
    );
  });

  it('emits UserEditBlock for both b1 and b2 on rapid cross-block IME compositions within 50ms', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_ime2', sortKey: 'a0', contentMd: 'One' });
    const b2 = makeBlock({ id: 'b2', lectureId: 'lec_ime2', sortKey: 'a1', contentMd: 'Two' });
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_ime2"
          revision={1}
          hydrateGeneration={1}
          blocks={[b1, b2]}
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
    const view = capturedEditor!.view;

    // Compose in b1, compositionend fires while view.composing is still true (schedules 30ms retry)
    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      capturedEditor!.commands.setTextSelection(b1End);
      view.dispatch(capturedEditor!.state.tr.insertText(' mới', b1End));
      view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
      vi.advanceTimersByTime(10);
      // User immediately switches to b2 and starts composing before b1's 30ms retry settles
      const b2End = capturedEditor!.state.doc.content.size - 1;
      capturedEditor!.commands.setTextSelection(b2End);
      view.dispatch(capturedEditor!.state.tr.insertText(' hai', b2End));
    });

    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
      vi.advanceTimersByTime(350);
    });

    expect(onEditBlock).toHaveBeenCalledTimes(2);
    expect(onEditBlock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        lectureId: 'lec_ime2',
        blockId: 'b1',
        contentMd: 'One mới',
      }),
    );
    expect(onEditBlock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        lectureId: 'lec_ime2',
        blockId: 'b2',
        contentMd: 'Two hai',
      }),
    );
  });

  it('flushes UserEditBlock on blur even when view.composing stays true longer than 120ms', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_blur_slow', contentMd: 'Hello' });
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_blur_slow"
          revision={1}
          hydrateGeneration={1}
          blocks={[b1]}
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
    const view = capturedEditor!.view;

    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      view.dispatch(capturedEditor!.state.tr.insertText(' phố', b1End));
      view.dom.dispatchEvent(new Event('blur', { bubbles: true }));
      vi.advanceTimersByTime(160);
    });

    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });

    expect(onEditBlock).toHaveBeenCalledTimes(1);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_blur_slow',
        blockId: 'b1',
        contentMd: 'Hello phố',
      }),
    );
  });

  it('flushes captured blur composition edit even if mode transitions from edit to live immediately after blur', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_blur_mode', contentMd: 'Hello' });
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

    const renderMode = async (mode: 'edit' | 'live') => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_blur_mode"
            revision={1}
            hydrateGeneration={1}
            blocks={[b1]}
            pendingPatch={null}
            mode={mode}
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderMode('edit');
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();
    const view = capturedEditor!.view;

    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      view.dispatch(capturedEditor!.state.tr.insertText(' mới', b1End));
      view.dom.dispatchEvent(new Event('blur', { bubbles: true }));
    });

    // Switch mode to 'live' before blur's 30ms retry settles
    await renderMode('live');
    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });

    expect(onEditBlock).toHaveBeenCalledTimes(1);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_blur_mode',
        blockId: 'b1',
        contentMd: 'Hello mới',
      }),
    );
  });

  it('preserves user edit and emits UserEditBlock when retract arrives while 280ms debounce timer is pending', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_r1', contentMd: 'Initial text' });
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_r1"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onPatchConsumed={() => {
              void renderWith(blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([b1], null);
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();

    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      capturedEditor!.commands.setTextSelection(b1End);
      capturedEditor!.view.dispatch(capturedEditor!.state.tr.insertText(' draft edit', b1End));
      vi.advanceTimersByTime(50);
    });

    await renderWith([b1], {
      lectureId: 'lec_r1',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'b1', reason: 'Corrected' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain(
      'Initial text draft edit',
    );
    expect(onEditBlock).toHaveBeenCalledTimes(1);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_r1',
        blockId: 'b1',
        contentMd: 'Initial text draft edit',
      }),
    );
  });

  it('does not emit UserEditBlock for a block currently mid-retract animation across mode switch and sibling edits', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_mid', sortKey: 'a0', contentMd: 'Retracting block' });
    const b2 = makeBlock({ id: 'b2', lectureId: 'lec_mid', sortKey: 'a1', contentMd: 'Surviving sibling' });
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

    const renderWith = async (
      blocks: NoteBlock[],
      pendingPatch: ApplyPatchOpsPayload | null,
      mode: 'edit' | 'live' = 'edit',
    ) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_mid"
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
            onPatchConsumed={() => {
              void renderWith(blocks, null, mode);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([b1, b2], null, 'edit');
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();
    const view = capturedEditor!.view;

    await renderWith([b2], {
      lectureId: 'lec_mid',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'b1', reason: 'Retracted' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(container.querySelectorAll('[data-block-id="b1"] .vn-strike-layer')).toHaveLength(1);

    // Mid-animation: attempt normal edit, IME composition + blur on retracting b1, then edit b2 & switch to live
    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      capturedEditor!.commands.setTextSelection(b1End);
      view.dispatch(capturedEditor!.state.tr.insertText(' late', b1End));
      view.dom.dispatchEvent(new Event('blur', { bubbles: true }));
    });
    Object.defineProperty(view, 'composing', { value: false, configurable: true });

    await act(async () => {
      const b2Start = capturedEditor!.state.doc.child(0).nodeSize + 1;
      const b2End = b2Start + capturedEditor!.state.doc.child(1).nodeSize - 2;
      capturedEditor!.commands.setTextSelection(b2End);
      view.dispatch(capturedEditor!.state.tr.insertText(' keep', b2End));
    });

    await renderWith([b2], null, 'live');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    const b1Calls = onEditBlock.mock.calls.filter((c) => c[0]?.blockId === 'b1');
    expect(b1Calls).toHaveLength(0);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_mid',
        blockId: 'b2',
        contentMd: 'Surviving sibling keep',
      }),
    );
  });

  it('preserves user composition and emits UserEditBlock when replace arrives during active IME composition followed by blur and mode -> live', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_r4', contentMd: 'Draft phrase' });
    const b1Rep = makeBlock({
      id: 'b1_rep',
      lectureId: 'lec_r4',
      contentMd: 'Clean replacement',
      revision: 2,
    });
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

    const renderWith = async (
      blocks: NoteBlock[],
      pendingPatch: ApplyPatchOpsPayload | null,
      mode: 'edit' | 'live' = 'edit',
    ) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_r4"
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
            onPatchConsumed={() => {
              void renderWith(blocks, null, mode);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([b1], null, 'edit');
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();
    const view = capturedEditor!.view;

    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      capturedEditor!.commands.setTextSelection(b1End);
      view.dispatch(capturedEditor!.state.tr.insertText(' mới', b1End));
    });

    await renderWith(
      [b1],
      {
        lectureId: 'lec_r4',
        revision: 2,
        mutations: [{ type: 'replace', retractedBlockId: 'b1', replacement: b1Rep }],
      },
      'edit',
    );

    await act(async () => {
      view.dom.dispatchEvent(new Event('blur', { bubbles: true }));
    });
    await renderWith([b1], null, 'live');
    Object.defineProperty(view, 'composing', { value: false, configurable: true });

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    expect(onEditBlock).toHaveBeenCalledTimes(1);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_r4',
        blockId: 'b1',
        contentMd: 'Draft phrase mới',
      }),
    );
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain(
      'Draft phrase mới',
    );
    expect(container.querySelector('[data-block-id="b1_rep"]')).toBeNull();
  });

  it('does not emit UserEditBlock when user deletes edited block from ProseMirror during 280ms debounce window', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const b0 = makeBlock({ id: 'b0', lectureId: 'lec_del_pm', sortKey: 'a0', contentMd: 'Block zero' });
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_del_pm', sortKey: 'a1', contentMd: 'Block one' });
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');

    // (a) Edit b1 -> delete b1 from doc -> edit b0 -> only b0 emitted
    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_del_pm"
          revision={1}
          hydrateGeneration={1}
          blocks={[b0, b1]}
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

    const editorA = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(editorA).toBeDefined();

    await act(async () => {
      const b1From = editorA!.state.doc.child(0).nodeSize;
      const b1End = b1From + editorA!.state.doc.child(1).nodeSize - 1;
      editorA!.commands.setTextSelection(b1End);
      editorA!.view.dispatch(editorA!.state.tr.insertText(' temp', b1End));
      vi.advanceTimersByTime(40);

      // Delete b1 from ProseMirror doc
      const b1NodeEnd = b1From + editorA!.state.doc.child(1).nodeSize;
      editorA!.view.dispatch(editorA!.state.tr.delete(b1From, b1NodeEnd));

      // Edit b0
      const b0End = editorA!.state.doc.child(0).nodeSize - 1;
      editorA!.commands.setTextSelection(b0End);
      editorA!.view.dispatch(editorA!.state.tr.insertText(' updated', b0End));
      vi.advanceTimersByTime(350);
    });

    expect(onEditBlock).toHaveBeenCalledTimes(1);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_del_pm',
        blockId: 'b0',
        contentMd: 'Block zero updated',
      }),
    );

    // (b) Edit sole b1 -> tr.delete(0, doc.content.size) leaving empty <p> -> onEditBlock NOT called
    onEditBlock.mockClear();
    await act(async () => {
      root!.unmount();
    });
    root = createRoot(container);
    setEditableSpy.mockClear();

    const soleB1 = makeBlock({ id: 'b1_sole', lectureId: 'lec_del_sole', contentMd: 'Only block' });
    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_del_sole"
          revision={1}
          hydrateGeneration={1}
          blocks={[soleB1]}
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

    const editorB = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(editorB).toBeDefined();

    await act(async () => {
      const endPos = editorB!.state.doc.child(0).nodeSize - 1;
      editorB!.commands.setTextSelection(endPos);
      editorB!.view.dispatch(editorB!.state.tr.insertText(' edited', endPos));
      vi.advanceTimersByTime(40);

      editorB!.view.dispatch(editorB!.state.tr.delete(0, editorB!.state.doc.content.size));
      vi.advanceTimersByTime(350);
    });

    expect(onEditBlock).not.toHaveBeenCalled();
  });

  it('does not emit UserEditBlock from MathBlockNode or CodeBlockNode popover Done after retract', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const blkM = makeBlock({
      id: 'blk_m',
      lectureId: 'lec_nv_ret',
      sortKey: 'a0',
      type: 'math',
      contentMd: 'x^2',
    });
    const blkC = makeBlock({
      id: 'blk_c',
      lectureId: 'lec_nv_ret',
      sortKey: 'a1',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int x = 1;',
    });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_nv_ret"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onPatchConsumed={() => {
              void renderWith(blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([blkM, blkC], null);

    // Open MathBlockNode popover, then retract blk_m, then click Done
    const mathEditBtn = container.querySelector(
      '[data-block-id="blk_m"] button[aria-label="Edit math formula"]',
    ) as HTMLButtonElement | null;
    expect(mathEditBtn).not.toBeNull();
    await act(async () => {
      mathEditBtn!.click();
    });

    await renderWith([blkC], {
      lectureId: 'lec_nv_ret',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'blk_m', reason: 'Retracted math' }],
    });

    const mathDoneBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement | undefined;
    expect(mathDoneBtn).toBeDefined();
    await act(async () => {
      mathDoneBtn!.click();
      vi.advanceTimersByTime(350);
    });
    expect(onEditBlock).not.toHaveBeenCalled();

    // Also verify CodeBlockNode popover Done after retract
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    const codeEditBtn = container.querySelector(
      '[data-block-id="blk_c"] button[aria-label="Edit code block"]',
    ) as HTMLButtonElement | null;
    expect(codeEditBtn).not.toBeNull();
    await act(async () => {
      codeEditBtn!.click();
    });

    await renderWith([], {
      lectureId: 'lec_nv_ret',
      revision: 3,
      mutations: [{ type: 'retract', blockId: 'blk_c', reason: 'Retracted code' }],
    });

    const codeDoneBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement | undefined;
    expect(codeDoneBtn).toBeDefined();
    await act(async () => {
      codeDoneBtn!.click();
      vi.advanceTimersByTime(350);
    });
    expect(onEditBlock).not.toHaveBeenCalled();
  });

  it('protects user_locked blocks from updateBlockInEditor, deleteBlockFromEditor, and LivingEditor AI patches', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const locked = makeBlock({
      id: 'b_lock',
      contentMd: 'Student locked paragraph',
      status: 'user_locked',
      revision: 2,
    });
    const editor = createLivingEditor({
      element: host,
      blocks: [locked],
      editable: true,
      onSeekAudio: vi.fn(),
    });

    expect(
      updateBlockInEditor(editor, {
        ...locked,
        contentMd: 'AI attempted overwrite',
        status: 'draft',
        revision: 3,
      }),
    ).toBe(false);
    expect(host.textContent).toContain('Student locked paragraph');
    expect(host.textContent).not.toContain('AI attempted overwrite');

    expect(deleteBlockFromEditor(editor, 'b_lock')).toBe(false);
    expect(host.textContent).toContain('Student locked paragraph');
    editor.destroy();
    host.remove();

    // Also verify LivingEditor patch handlers ignore AI retract/replace/update on user_locked nodes
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={pendingPatch?.revision ?? 2}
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

    await renderWith([locked], null);
    await renderWith([locked], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [
        {
          type: 'update',
          block: { ...locked, contentMd: 'AI overwrite', status: 'draft', revision: 3 },
        },
        { type: 'retract', blockId: 'b_lock', reason: 'AI retract' },
        {
          type: 'replace',
          retractedBlockId: 'b_lock',
          replacement: makeBlock({ id: 'b_rep', contentMd: 'AI replace', status: 'stable', revision: 3 }),
        },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(1100);
    });
    expect(container.querySelector('[data-block-id="b_lock"]')?.textContent).toContain('Student locked paragraph');
    expect(container.textContent).not.toContain('AI overwrite');
    expect(container.textContent).not.toContain('AI replace');
  });

  it('opens MathBlockNode popover when clicking .katex in edit mode and blocks Done on invalid TeX in MathBlockNode & InlineMathNode', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const mathBlock = makeBlock({
      id: 'blk_math',
      type: 'math',
      contentMd: 'O(n \\log n)',
      status: 'stable',
    });
    const inlineBlock = makeBlock({
      id: 'blk_inline',
      sortKey: 'a1',
      type: 'paragraph',
      contentMd: 'Formula $x^2$ here',
      status: 'stable',
    });

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={[mathBlock, inlineBlock]}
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

    // Clicking .katex inside MathBlockNode opens popover
    const mathKatex = container.querySelector('[data-block-id="blk_math"] .katex') as HTMLElement | null;
    expect(mathKatex).not.toBeNull();
    await act(async () => {
      mathKatex!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-label="Edit Math Formula"]') as HTMLElement | null;
    expect(dialog).not.toBeNull();

    const textarea = dialog!.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(textarea, '\\frac{a');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(dialog!.textContent).toContain('Check formula syntax');
    const doneBtn = Array.from(dialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    expect(doneBtn.disabled).toBe(true);
    await act(async () => {
      doneBtn.click();
    });
    expect(document.body.querySelector('[role="dialog"][aria-label="Edit Math Formula"]')).not.toBeNull();
    expect(onEditBlock).not.toHaveBeenCalled();

    // Close MathBlockNode popover via Cancel and verify InlineMathNode Done also disables on invalid TeX
    const cancelBtn = Array.from(dialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
    });

    const inlineMathBtn = container.querySelector('[data-block-id="blk_inline"] button[aria-label="Edit math formula"]') as HTMLButtonElement | null;
    expect(inlineMathBtn).not.toBeNull();
    await act(async () => {
      inlineMathBtn!.click();
    });

    const inlineDialog = document.body.querySelector('[role="dialog"][aria-label="Edit Math Formula"]') as HTMLElement | null;
    expect(inlineDialog).not.toBeNull();
    const inlineTextarea = inlineDialog!.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(inlineTextarea, '\\frac{a');
      inlineTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const inlineDoneBtn = Array.from(inlineDialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    expect(inlineDoneBtn.disabled).toBe(true);
    expect(onEditBlock).not.toHaveBeenCalled();
  });

  it('editing InlineMathNode in b_b while selection is in b_a emits UserEditBlock for b_b, locks b_b, and leaves b_a unlocked', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    const bA = makeBlock({
      id: 'b_a',
      sortKey: 'a0',
      type: 'paragraph',
      contentMd: 'Paragraph A',
      status: 'draft',
    });
    const bB = makeBlock({
      id: 'b_b',
      sortKey: 'a1',
      type: 'paragraph',
      contentMd: 'Inline $x^2$ here',
      status: 'draft',
    });

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={[bA, bB]}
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
    await act(async () => {
      capturedEditor!.commands.setTextSelection(2);
    });

    const inlineMathBtn = container.querySelector(
      '[data-block-id="b_b"] button[aria-label="Edit math formula"]',
    ) as HTMLButtonElement | null;
    expect(inlineMathBtn).not.toBeNull();

    await act(async () => {
      inlineMathBtn!.click();
    });

    const inlineDialog = document.body.querySelector(
      '[role="dialog"][aria-label="Edit Math Formula"]',
    ) as HTMLElement | null;
    expect(inlineDialog).not.toBeNull();

    const textarea = inlineDialog!.querySelector('#inline-math-formula') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(textarea, 'y^3');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const doneBtn = Array.from(inlineDialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    expect(doneBtn.disabled).toBe(false);

    await act(async () => {
      doneBtn.click();
    });

    expect(container.querySelector('[data-block-id="b_b"]')?.getAttribute('data-block-status')).toBe(
      'user_locked',
    );
    expect(container.querySelector('[data-block-id="b_a"]')?.getAttribute('data-block-status')).toBe(
      'draft',
    );

    await act(async () => {
      vi.advanceTimersByTime(400);
    });

    expect(onEditBlock).toHaveBeenCalledTimes(1);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_1',
        blockId: 'b_b',
        contentMd: 'Inline $y^3$ here',
      }),
    );
  });

  it('marks edited block user_locked immediately inside 280ms debounce window and resists retract/update/replace', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    const b1 = makeBlock({
      id: 'b1',
      lectureId: 'lec_deb',
      contentMd: 'Initial text',
      status: 'draft',
    });
    const bRep = makeBlock({
      id: 'b1_rep',
      lectureId: 'lec_deb',
      contentMd: 'AI replacement',
      status: 'stable',
      revision: 2,
    });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_deb"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onPatchConsumed={() => {
              void renderWith(blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([b1], null);
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();

    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      capturedEditor!.commands.setTextSelection(b1End);
      capturedEditor!.view.dispatch(capturedEditor!.state.tr.insertText(' edited', b1End));
      vi.advanceTimersByTime(50);
    });

    // Immediately locked before 280ms debounce fires
    expect(container.querySelector('[data-block-id="b1"]')?.getAttribute('data-block-status')).toBe(
      'user_locked',
    );
    expect(onEditBlock).not.toHaveBeenCalled();

    // Incoming retract/update/replace inside 280ms window must NOT delete or overwrite b1
    await renderWith([b1], {
      lectureId: 'lec_deb',
      revision: 2,
      mutations: [
        { type: 'update', block: { ...b1, contentMd: 'AI overwrite', status: 'draft', revision: 2 } },
        { type: 'retract', blockId: 'b1', reason: 'Corrected' },
        { type: 'replace', retractedBlockId: 'b1', replacement: bRep },
      ],
    });

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('Initial text edited');
    expect(container.textContent).not.toContain('AI overwrite');
    expect(container.textContent).not.toContain('AI replacement');
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_deb',
        blockId: 'b1',
        contentMd: 'Initial text edited',
      }),
    );
  });

  it('protects actively composing block from AI replace/retract without early emit and locks node on immediate blur', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    const b1 = makeBlock({
      id: 'b1',
      lectureId: 'lec_ime_lock',
      contentMd: 'Xin',
      status: 'draft',
    });
    const bRep = makeBlock({
      id: 'b1_rep',
      lectureId: 'lec_ime_lock',
      contentMd: 'Replaced by AI',
      status: 'stable',
      revision: 2,
    });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_ime_lock"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onPatchConsumed={() => {
              void renderWith(blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([b1], null);
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();
    const view = capturedEditor!.view;

    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      capturedEditor!.commands.setTextSelection(b1End);
      view.dispatch(capturedEditor!.state.tr.insertText(' chào', b1End));
      vi.advanceTimersByTime(100);
    });
    expect(onEditBlock).not.toHaveBeenCalled();

    // AI replace arrives while view.composing is still true -> must NOT replace b1
    await renderWith([b1], {
      lectureId: 'lec_ime_lock',
      revision: 2,
      mutations: [{ type: 'replace', retractedBlockId: 'b1', replacement: bRep }],
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(container.querySelector('[data-block-id="b1"]')).not.toBeNull();
    expect(container.querySelector('[data-block-id="b1_rep"]')).toBeNull();

    // Blur completes composition -> ProseMirror node is marked user_locked and edit emits immediately
    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      view.dom.dispatchEvent(new Event('blur', { bubbles: true }));
    });

    expect(container.querySelector('[data-block-id="b1"]')?.getAttribute('data-block-status')).toBe(
      'user_locked',
    );
    expect(onEditBlock).toHaveBeenCalledTimes(1);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_ime_lock',
        blockId: 'b1',
        contentMd: 'Xin chào',
      }),
    );
  });

  it('does not emit UserEditBlock or leave zombie user_locked MathBlockNode when popover Done is clicked mid-retract', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const onLockBlock = vi.fn();
    const bMath = makeBlock({
      id: 'b_m',
      lectureId: 'lec_m_ret',
      sortKey: 'a0',
      type: 'math',
      contentMd: 'x + 1',
      status: 'draft',
    });
    const bKeep = makeBlock({
      id: 'b_keep',
      lectureId: 'lec_m_ret',
      sortKey: 'a1',
      type: 'paragraph',
      contentMd: 'Surviving block',
      status: 'draft',
    });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_m_ret"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onLockBlock={onLockBlock}
            onPatchConsumed={() => {
              void renderWith(blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([bMath, bKeep], null);
    await renderWith([bKeep], {
      lectureId: 'lec_m_ret',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'b_m', reason: 'Retracted math' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
    });

    const mathEditBtn = container.querySelector(
      '[data-block-id="b_m"] button[aria-label="Edit math formula"]',
    ) as HTMLButtonElement | null;
    expect(mathEditBtn).not.toBeNull();
    await act(async () => {
      mathEditBtn!.click();
    });

    const dialog = document.body.querySelector(
      '[role="dialog"][aria-label="Edit Math Formula"]',
    ) as HTMLElement | null;
    expect(dialog).not.toBeNull();
    const textarea = dialog!.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(textarea, 'y + 2');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const doneBtn = Array.from(dialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    await act(async () => {
      doneBtn.click();
    });

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    expect(onEditBlock).not.toHaveBeenCalled();
    expect(onLockBlock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-block-id="b_m"]')).toBeNull();
    expect(container.querySelector('[data-block-id="b_keep"]')).not.toBeNull();
  });

  it('does not emit UserEditBlock or leave zombie user_locked CodeBlockNode when popover Done is clicked mid-retract', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const onLockBlock = vi.fn();
    const bCode = makeBlock({
      id: 'b_c',
      lectureId: 'lec_c_ret',
      sortKey: 'a0',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int x = 1;',
      status: 'draft',
    });
    const bKeep = makeBlock({
      id: 'b_keep',
      lectureId: 'lec_c_ret',
      sortKey: 'a1',
      type: 'paragraph',
      contentMd: 'Surviving block',
      status: 'draft',
    });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_c_ret"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onLockBlock={onLockBlock}
            onPatchConsumed={() => {
              void renderWith(blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([bCode, bKeep], null);
    await renderWith([bKeep], {
      lectureId: 'lec_c_ret',
      revision: 2,
      mutations: [{ type: 'retract', blockId: 'b_c', reason: 'Retracted code' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
    });

    const codeEditBtn = container.querySelector(
      '[data-block-id="b_c"] button[aria-label="Edit code block"]',
    ) as HTMLButtonElement | null;
    expect(codeEditBtn).not.toBeNull();
    await act(async () => {
      codeEditBtn!.click();
    });

    const dialog = document.body.querySelector(
      '[role="dialog"][aria-label="Edit Code"]',
    ) as HTMLElement | null;
    expect(dialog).not.toBeNull();
    const textarea = dialog!.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(textarea, 'int z = 9;');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const doneBtn = Array.from(dialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    await act(async () => {
      doneBtn.click();
    });

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    expect(onEditBlock).not.toHaveBeenCalled();
    expect(onLockBlock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-block-id="b_c"]')).toBeNull();
    expect(container.querySelector('[data-block-id="b_keep"]')).not.toBeNull();
  });

  it('transitions MathBlockNode and CodeBlockNode to user_locked via BlockEditSyncController on normal popover Done', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const onLockBlock = vi.fn();
    const bMath = makeBlock({
      id: 'b_m_ok',
      lectureId: 'lec_nv_ok',
      sortKey: 'a0',
      type: 'math',
      contentMd: 'x^2',
      status: 'draft',
    });
    const bCode = makeBlock({
      id: 'b_c_ok',
      lectureId: 'lec_nv_ok',
      sortKey: 'a1',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int x = 1;',
      status: 'draft',
    });

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_nv_ok"
          revision={1}
          hydrateGeneration={1}
          blocks={[bMath, bCode]}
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

    // Edit MathBlockNode
    const mathEditBtn = container.querySelector(
      '[data-block-id="b_m_ok"] button[aria-label="Edit math formula"]',
    ) as HTMLButtonElement;
    await act(async () => {
      mathEditBtn.click();
    });
    const mathDialog = document.body.querySelector(
      '[role="dialog"][aria-label="Edit Math Formula"]',
    ) as HTMLElement;
    const mathTa = mathDialog.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(mathTa, 'y^3');
      mathTa.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const mathDone = Array.from(mathDialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    await act(async () => {
      mathDone.click();
    });

    expect(
      container.querySelector('[data-block-id="b_m_ok"]')?.getAttribute('data-block-status'),
    ).toBe('user_locked');
    expect(onLockBlock).toHaveBeenCalledWith('lec_nv_ok', 'b_m_ok');
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_nv_ok',
        blockId: 'b_m_ok',
        type: 'math',
        contentMd: 'y^3',
      }),
    );

    // Edit CodeBlockNode
    const codeEditBtn = container.querySelector(
      '[data-block-id="b_c_ok"] button[aria-label="Edit code block"]',
    ) as HTMLButtonElement;
    await act(async () => {
      codeEditBtn.click();
    });
    const codeDialog = document.body.querySelector(
      '[role="dialog"][aria-label="Edit Code"]',
    ) as HTMLElement;
    const codeTa = codeDialog.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(codeTa, 'int z = 9;');
      codeTa.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const codeDone = Array.from(codeDialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    await act(async () => {
      codeDone.click();
    });

    expect(
      container.querySelector('[data-block-id="b_c_ok"]')?.getAttribute('data-block-status'),
    ).toBe('user_locked');
    expect(onLockBlock).toHaveBeenCalledWith('lec_nv_ok', 'b_c_ok');
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_nv_ok',
        blockId: 'b_c_ok',
        type: 'code',
        contentMd: 'int z = 9;',
        codeLang: 'cpp',
      }),
    );
  });

  it('preserves replaced blockId, .vn-block/timestamp chip, user_locked status, and emits UserEditBlock on Ctrl+A AllSelection text replacement', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const onLockBlock = vi.fn();
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    const blk1 = makeBlock({
      id: 'blk_1',
      lectureId: 'lec_all_sel',
      sortKey: 'a0',
      type: 'paragraph',
      contentMd: 'Initial lecture note line',
      audioStartMs: 12_000,
      audioEndMs: 18_000,
      status: 'draft',
      revision: 3,
    });

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_all_sel"
          revision={1}
          hydrateGeneration={1}
          blocks={[blk1]}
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

    await act(async () => {
      // Simulate Ctrl+A (AllSelection) followed by typing replacement text
      const selTr = capturedEditor!.state.tr.setSelection(
        new AllSelection(capturedEditor!.state.doc),
      );
      capturedEditor!.view.dispatch(selTr);
      const replaceTr = capturedEditor!.state.tr.insertText(
        'Student locked revision',
        capturedEditor!.state.selection.from,
        capturedEditor!.state.selection.to,
      );
      capturedEditor!.view.dispatch(replaceTr);
      vi.advanceTimersByTime(350);
    });

    const firstChild = capturedEditor!.state.doc.child(0);
    expect(firstChild.attrs.blockId).toBe('blk_1');
    expect(firstChild.attrs.audioStartMs).toBe(12_000);
    expect(firstChild.attrs.audioEndMs).toBe(18_000);
    expect(firstChild.attrs.revision).toBe(3);
    expect(firstChild.attrs.status).toBe('user_locked');

    const blockEl = container.querySelector('.vn-block[data-block-id="blk_1"]');
    expect(blockEl).not.toBeNull();
    expect(blockEl?.getAttribute('data-block-status')).toBe('user_locked');
    expect(blockEl?.querySelector('button.vn-ts-chip')).not.toBeNull();
    expect(blockEl?.textContent).toContain('Student locked revision');

    expect(onLockBlock).toHaveBeenCalledWith('lec_all_sel', 'blk_1');
    expect(onEditBlock).toHaveBeenCalledTimes(1);
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_all_sel',
        blockId: 'blk_1',
        type: 'paragraph',
        contentMd: 'Student locked revision',
      }),
    );
  });

  it('restores scroll to restoreAnchorBlockId across StrictMode remounts and notifies onAnchorRestored after 2 rAFs', async () => {
    const { StrictMode } = await import('react');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });

    const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Block 1' });
    const b2 = makeBlock({ id: 'b2', sortKey: 'a1', contentMd: 'Anchor Block 2' });
    const b3 = makeBlock({ id: 'b3', sortKey: 'a2', contentMd: 'Block 3' });

    const onAnchorRestored = vi.fn();
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    await act(async () => {
      root!.render(
        <StrictMode>
          <LivingEditor
            lectureId="lec_1"
            revision={1}
            hydrateGeneration={1}
            blocks={[b1, b2, b3]}
            pendingPatch={null}
            mode="live"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            restoreAnchorBlockId="b2"
            onAnchorRestored={onAnchorRestored}
            onSeekAudio={vi.fn()}
          />
        </StrictMode>,
      );
      await Promise.resolve();
    });

    // Not notified before rAFs fire (StrictMode cancelled first mount's rAF)
    expect(onAnchorRestored).not.toHaveBeenCalled();

    // Run 2 animation frames for active mount
    while (rafQueue.size > 0) {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) {
        cb(performance.now());
      }
    }

    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: 'auto',
      block: 'center',
    });
    expect(onAnchorRestored).toHaveBeenCalledTimes(1);
  });

  it('re-syncs non-user_locked blocks from edit-mode HydrateState when switching back to live while preserving user_locked edits', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b0 = makeBlock({ id: 'b0', sortKey: 'a0', contentMd: 'User base', status: 'draft', revision: 1 });
    const b1 = makeBlock({ id: 'b1', sortKey: 'a1', contentMd: 'Draft v1', status: 'draft', revision: 1 });
    const b1Consolidated = makeBlock({
      id: 'b1',
      sortKey: 'a1',
      contentMd: 'Consolidated v2',
      status: 'stable',
      revision: 2,
    });
    const b2New = makeBlock({
      id: 'b2',
      sortKey: 'a2',
      contentMd: 'New consolidated block',
      status: 'stable',
      revision: 2,
    });

    const renderWith = async (mode: 'live' | 'edit', hydrateGen: number, blocks: NoteBlock[]) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_1"
            revision={hydrateGen}
            hydrateGeneration={hydrateGen}
            blocks={blocks}
            pendingPatch={null}
            mode={mode}
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith('edit', 1, [b0, b1]);

    // Simulate local user edit locking b0 in ProseMirror
    const b0El = container.querySelector('[data-block-id="b0"]');
    expect(b0El).not.toBeNull();

    // Same-lecture HydrateState arrives while mode === 'edit'
    await renderWith('edit', 2, [b0, b1Consolidated, b2New]);

    // Switch back to 'live' -> b1Consolidated and b2New MUST appear in DOM
    await renderWith('live', 2, [b0, b1Consolidated, b2New]);

    const ids = Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
      el.getAttribute('data-block-id'),
    );
    expect(ids).toEqual(['b0', 'b1', 'b2']);
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('Consolidated v2');
    expect(container.querySelector('[data-block-id="b2"]')?.textContent).toContain('New consolidated block');
  });

  it('flushes ALL modified blocks on compositionend after multi-block edit while view.composing is true', async () => {
    const onEditBlock = vi.fn();
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'First' });
    const b2 = makeBlock({ id: 'b2', sortKey: 'a1', contentMd: 'Second' });

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={[b1, b2]}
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
    const view = capturedEditor!.view;

    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      const pos1 = 2;
      const pos2 = capturedEditor!.state.doc.child(0).nodeSize + 2;
      const tr = capturedEditor!.state.tr.insertText('A', pos1).insertText('B', pos2 + 1);
      view.dispatch(tr);
      vi.advanceTimersByTime(350);
    });
    expect(onEditBlock).not.toHaveBeenCalled();

    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionend'));
      vi.advanceTimersByTime(350);
    });

    const emittedIds = onEditBlock.mock.calls.map((c) => c[0]?.blockId).sort();
    expect(emittedIds).toEqual(['b1', 'b2']);
  });

  it('cancels deferred replace insertion cleanly when retract(replacement.id) arrives while pendingPortalCount > 0', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const b1 = makeBlock({ id: 'b1', sortKey: 'a0', contentMd: 'Original block 1' });
    const cPortal = makeBlock({
      id: 'c_portal',
      sortKey: 'a1',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int a = 1;',
      revision: 2,
    });
    const b1New = makeBlock({ id: 'b1_new', sortKey: 'a0', contentMd: 'Replacement 1', revision: 3 });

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

    await renderWith([b1, cPortal], null);

    // Start replace(b1 -> b1_new)
    await renderWith([b1New, cPortal], {
      lectureId: 'lec_1',
      revision: 3,
      mutations: [{ type: 'replace', retractedBlockId: 'b1', replacement: b1New }],
    });

    // At t=990ms (just before b1's 1000ms retract commit), insert c_portal_2 so pendingPortalCount > 0 when b1 commits at t=1000ms!
    await act(async () => {
      vi.advanceTimersByTime(990);
    });
    const cPortal2 = makeBlock({
      id: 'c_portal_2',
      sortKey: 'a2',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int b = 2;',
      revision: 4,
    });
    await renderWith([b1New, cPortal, cPortal2], {
      lectureId: 'lec_1',
      revision: 4,
      mutations: [{ type: 'insert', afterBlockId: 'c_portal', block: cPortal2 }],
    });

    // Advance 20ms so b1 commits at t=1000ms while c_portal_2's portal is pending (50ms fallback)
    await act(async () => {
      vi.advanceTimersByTime(20);
      await Promise.resolve();
    });

    // Update b1_new while deferred -> must preserve slot 0 and latest text
    const b1NewUpdated = makeBlock({
      id: 'b1_new',
      sortKey: 'a0',
      contentMd: 'Replacement 1 updated',
      revision: 5,
    });
    await renderWith([b1NewUpdated, cPortal, cPortal2], {
      lectureId: 'lec_1',
      revision: 5,
      mutations: [{ type: 'update', block: b1NewUpdated }],
    });

    await act(async () => {
      vi.advanceTimersByTime(350);
      await Promise.resolve();
    });
    const idsAfterUpdate = Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
      el.getAttribute('data-block-id'),
    );
    expect(idsAfterUpdate).toEqual(['b1_new', 'c_portal', 'c_portal_2']);
    expect(container.querySelector('[data-block-id="b1_new"]')?.textContent).toContain(
      'Replacement 1 updated',
    );

    // Retract b1_new -> must remove cleanly with zero zombie
    await renderWith([cPortal, cPortal2], {
      lectureId: 'lec_1',
      revision: 6,
      mutations: [{ type: 'retract', blockId: 'b1_new', reason: 'cancelled' }],
    });

    await act(async () => {
      vi.advanceTimersByTime(1200);
      await Promise.resolve();
    });

    const ids = Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
      el.getAttribute('data-block-id'),
    );
    expect(ids).toEqual(['c_portal', 'c_portal_2']);
  });

  it('preserves Plain Text in CodeBlockNode Edit popover, normalizes plaintext to null, and round-trips bold+code inline markdown', async () => {
    // 1. Bold + code inline round-trip
    const parsed = parseInlineMarkdown('Use **`binarySearch`** here');
    expect(parsed).toEqual([
      { type: 'text', text: 'Use ' },
      {
        type: 'text',
        text: 'binarySearch',
        marks: expect.arrayContaining([{ type: 'code' }, { type: 'bold' }]),
      },
      { type: 'text', text: ' here' },
    ]);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const bInline = makeBlock({
      id: 'b_inline',
      type: 'paragraph',
      contentMd: 'Use **`binarySearch`** here',
    });
    const bCodeNull = makeBlock({
      id: 'b_code_plain',
      type: 'code',
      codeLang: null,
      contentMd: 'echo hello',
    });
    const standaloneEd = createLivingEditor({
      element: host,
      blocks: [bInline, bCodeNull],
      editable: true,
      onSeekAudio: vi.fn(),
    });

    const extractedInline = extractBlockContentMd(standaloneEd.state.doc.child(0));
    expect(extractedInline.contentMd).toBe('Use **`binarySearch`** here');

    const extractedCode = extractBlockContentMd(standaloneEd.state.doc.child(1));
    expect(extractedCode.codeLang).toBeNull();

    // Select the codeBlock NodeSelection so selectionInside === true in updateBlockInEditor
    standaloneEd.commands.setNodeSelection(standaloneEd.state.doc.child(0).nodeSize);
    const dispatchSpy = vi.spyOn(standaloneEd.view, 'dispatch');
    updateBlockInEditor(standaloneEd, { ...bCodeNull, status: 'user_locked', revision: 2 });
    expect(dispatchSpy).not.toHaveBeenCalled();
    standaloneEd.destroy();

    // 2. CodeBlockNode Edit popover displays Plain Text (not C++) and emits codeLang: null
    const onEditBlock = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <LivingEditor
          lectureId="lec_1"
          revision={1}
          hydrateGeneration={1}
          blocks={[bCodeNull]}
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
      vi.advanceTimersByTime(50);
    });

    const editBtn = container.querySelector('button[aria-label="Edit code block"]') as HTMLButtonElement;
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn.click();
      await Promise.resolve();
    });

    const selectTrigger = document.body.querySelector('button[role="combobox"]') as HTMLButtonElement;
    expect(selectTrigger).not.toBeNull();
    expect(selectTrigger.textContent).toContain('Plain Text');

    const doneBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    await act(async () => {
      doneBtn.click();
      await Promise.resolve();
    });

    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        blockId: 'b_code_plain',
        type: 'code',
        codeLang: null,
      }),
    );
  });

  it('defers AI update targeting the composing block during compositionstart..compositionend and flushes atomically right after compositionend', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_telex_1', sortKey: 'V', contentMd: 'Draft intro', status: 'draft' });
    const b2 = makeBlock({ id: 'b2', lectureId: 'lec_telex_1', sortKey: 'W', contentMd: 'Sibling draft', status: 'draft' });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_telex_1"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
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
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();
    const view = capturedEditor!.view;

    // Cursor inside b1 and IME composition starts (before any text transaction fires)
    await act(async () => {
      capturedEditor!.commands.setTextSelection(3);
      view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });

    const b1Updated = { ...b1, contentMd: 'AI updated intro', revision: 2 };
    const b2Updated = { ...b2, contentMd: 'AI updated sibling', revision: 2 };

    await renderWith([b1Updated, b2Updated], {
      lectureId: 'lec_telex_1',
      revision: 2,
      mutations: [
        { type: 'update', block: b1Updated },
        { type: 'update', block: b2Updated },
      ],
    });

    // Sibling block b2 updates immediately, while composing block b1 is strictly deferred!
    expect(container.querySelector('[data-block-id="b2"]')?.textContent).toContain('AI updated sibling');
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('Draft intro');
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).not.toContain('AI updated intro');

    // Once compositionend fires (with no user edit committed), deferred patch flushes cleanly after 1 async tick
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    // Still deferred on synchronous compositionend tick so WebKit DOMObserver/input can lock edits first
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('Draft intro');

    await act(async () => {
      vi.advanceTimersByTime(35);
    });
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('AI updated intro');
  });

  it('preserves Vietnamese Telex diacritics and user_locked when AI patches arrive during compositionstart..compositionend', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_telex_2', sortKey: 'V', contentMd: 'Học ', status: 'draft' });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_telex_2"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onPatchConsumed={() => {
              void renderWith(blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([b1], null);
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();
    const view = capturedEditor!.view;

    // Start Vietnamese Telex composition at end of b1 BEFORE any text is inserted
    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      capturedEditor!.commands.setTextSelection(b1End);
      view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });

    // Competing AI update + retract arrive BEFORE user commits Telex diacritic
    await renderWith([b1], {
      lectureId: 'lec_telex_2',
      revision: 2,
      mutations: [
        { type: 'update', block: { ...b1, contentMd: 'AI overwrite before diacritic', revision: 2 } },
      ],
    });
    await renderWith([b1], {
      lectureId: 'lec_telex_2',
      revision: 3,
      mutations: [{ type: 'retract', blockId: 'b1', reason: 'AI retract' }],
    });

    // User's composing block was untouched during composition
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('Học ');
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).not.toContain('AI overwrite');

    // User finishes Telex composition with Vietnamese diacritics
    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      view.dispatch(capturedEditor!.state.tr.insertText('tiếng Việt', b1End));
    });

    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
      vi.advanceTimersByTime(320);
    });

    const b1El = container.querySelector('[data-block-id="b1"]');
    expect(b1El).not.toBeNull();
    expect(b1El?.getAttribute('data-block-status')).toBe('user_locked');
    expect(extractBlockContentMd(capturedEditor!.state.doc.child(0)).contentMd).toBe('Học tiếng Việt');
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        lectureId: 'lec_telex_2',
        blockId: 'b1',
        contentMd: 'Học tiếng Việt',
      }),
    );
  });

  it('flushes causally dependent deferred replace and insert atomically once view.composing clears after compositionend', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_telex_3', sortKey: 'V', contentMd: 'Original', status: 'draft' });
    const b1V2 = makeBlock({ id: 'b1_v2', lectureId: 'lec_telex_3', sortKey: 'V', contentMd: 'Replaced', status: 'stable', revision: 2 });
    const bAfter = makeBlock({ id: 'b_after', lectureId: 'lec_telex_3', sortKey: 'W', contentMd: 'Follow up', status: 'stable', revision: 2 });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_telex_3"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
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

    await renderWith([b1], null);
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();
    const view = capturedEditor!.view;

    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      capturedEditor!.commands.setTextSelection(2);
      view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });

    await renderWith([b1V2, bAfter], {
      lectureId: 'lec_telex_3',
      revision: 2,
      mutations: [
        { type: 'replace', retractedBlockId: 'b1', replacement: b1V2 },
        { type: 'insert', block: bAfter, afterBlockId: 'b1_v2' },
      ],
    });

    // Neither mutation applies while composing
    expect(container.querySelector('[data-block-id="b1"]')).not.toBeNull();
    expect(container.querySelector('[data-block-id="b1_v2"]')).toBeNull();
    expect(container.querySelector('[data-block-id="b_after"]')).toBeNull();

    // WebKit/Chromium quirk: compositionend fires 1 tick before view.composing flips false
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    expect(container.querySelector('[data-block-id="b1_v2"]')).toBeNull();

    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });

    const ids = Array.from(container.querySelectorAll('[data-block-id]')).map((el) =>
      el.getAttribute('data-block-id'),
    );
    expect(ids).toEqual(['b1_v2', 'b_after']);
  });

  it('prevents WebKit compositionend->delayed-input race from clobbering freshly committed Vietnamese diacritics', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onEditBlock = vi.fn();
    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_webkit_race', sortKey: 'V', contentMd: 'Môn ', status: 'draft' });

    const renderWith = async (blocks: NoteBlock[], pendingPatch: ApplyPatchOpsPayload | null) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_webkit_race"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode="edit"
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onPatchConsumed={() => {
              void renderWith(blocks, null);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([b1], null);
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();
    const view = capturedEditor!.view;

    await act(async () => {
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      capturedEditor!.commands.setTextSelection(b1End);
      view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });

    await renderWith([b1], {
      lectureId: 'lec_webkit_race',
      revision: 2,
      mutations: [
        { type: 'update', block: { ...b1, contentMd: 'Competing AI overwrite', revision: 2 } },
      ],
    });

    // WebKit fires compositionend with view.composing === false BEFORE MutationObserver/input dispatches onUpdate
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
      vi.advanceTimersByTime(10);
      // Delayed WebKit input commits Vietnamese diacritics before the 30ms flush tick elapses
      const b1End = capturedEditor!.state.doc.child(0).nodeSize - 1;
      view.dispatch(capturedEditor!.state.tr.insertText('Giải tích', b1End));
      vi.advanceTimersByTime(320);
    });

    expect(extractBlockContentMd(capturedEditor!.state.doc.child(0)).contentMd).toBe('Môn Giải tích');
    expect(container.querySelector('[data-block-id="b1"]')?.getAttribute('data-block-status')).toBe('user_locked');
    expect(onEditBlock).toHaveBeenCalledWith(
      expect.objectContaining({ blockId: 'b1', contentMd: 'Môn Giải tích' }),
    );
  });

  it('recovers cleanly on edit->live switch while view.composing is true and flushes patches when composing clears past 120ms', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const setEditableSpy = vi.spyOn(Editor.prototype, 'setEditable');
    const b1 = makeBlock({ id: 'b1', lectureId: 'lec_mode_strand', sortKey: 'V', contentMd: 'Before live', status: 'draft' });

    const renderWith = async (
      blocks: NoteBlock[],
      pendingPatch: ApplyPatchOpsPayload | null,
      mode: 'edit' | 'live',
    ) => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId="lec_mode_strand"
            revision={pendingPatch?.revision ?? 1}
            hydrateGeneration={1}
            blocks={blocks}
            pendingPatch={pendingPatch}
            mode={mode}
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onPatchConsumed={() => {
              void renderWith(blocks, null, mode);
            }}
          />,
        );
        await Promise.resolve();
      });
    };

    await renderWith([b1], null, 'edit');
    const capturedEditor = setEditableSpy.mock.instances[0] as Editor | undefined;
    expect(capturedEditor).toBeDefined();
    const view = capturedEditor!.view;

    // Start composition and hold view.composing === true while toggling edit -> live without compositionend
    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      capturedEditor!.commands.setTextSelection(2);
      view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });

    const b1Updated = { ...b1, contentMd: 'After delayed live flush', revision: 2 };
    await renderWith([b1Updated], {
      lectureId: 'lec_mode_strand',
      revision: 2,
      mutations: [{ type: 'update', block: b1Updated }],
    }, 'edit');
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('Before live');

    // Toggle to live mode while view.composing is still true (no compositionend delivered)
    await renderWith([b1Updated], null, 'live');

    // Keep view.composing true past the old 120ms retry cap (240ms), then clear it
    await act(async () => {
      vi.advanceTimersByTime(240);
    });
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('Before live');

    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      vi.advanceTimersByTime(60);
    });

    // Queued patch flushes cleanly and subsequent live patches are not stranded
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('After delayed live flush');

    const b1LiveNext = { ...b1, contentMd: 'Subsequent live stream', revision: 3 };
    await renderWith([b1LiveNext], {
      lectureId: 'lec_mode_strand',
      revision: 3,
      mutations: [{ type: 'update', block: b1LiveNext }],
    }, 'live');
    expect(container.querySelector('[data-block-id="b1"]')?.textContent).toContain('Subsequent live stream');
  });

  function createEditableSyncHarness(options: {
    lectureId: string;
    initialBlocks: NoteBlock[];
    applyHostEdit?: boolean;
    applyHostDelete?: boolean;
    onDeleteImpl?: (lectureId: string, blockId: string) => unknown;
    onEditImpl?: (payload: {
      lectureId: string;
      blockId: string;
      type?: NoteBlock['type'] | null;
      contentMd: string;
      codeLang?: string | null;
    }) => void;
    onDocumentUndoImpl?: () => void;
  }) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    let lectureId = options.lectureId;
    let blocks = options.initialBlocks;
    let hydrateGen = 1;
    let forceSyncNonce = 0;
    let mode: EditorMode = 'edit';

    const onEditBlock = vi.fn((payload: {
      lectureId: string;
      blockId: string;
      type?: NoteBlock['type'] | null;
      contentMd: string;
      codeLang?: string | null;
    }) => {
      options.onEditImpl?.(payload);
      if (options.applyHostEdit) {
        blocks = blocks.map((b) =>
          b.id === payload.blockId
            ? {
                ...b,
                type: payload.type ?? b.type,
                contentMd: payload.contentMd,
                codeLang: payload.codeLang !== undefined ? payload.codeLang : b.codeLang,
                status: 'user_locked',
                revision: b.revision + 1,
              }
            : b,
        );
        hydrateGen += 1;
      }
    });
    const onLockBlock = vi.fn();
    const onDeleteBlock = vi.fn((targetLectureId: string, blockId: string) => {
      const customResult = options.onDeleteImpl?.(targetLectureId, blockId);
      if (options.applyHostDelete) {
        blocks = blocks.filter((b) => b.id !== blockId);
        hydrateGen += 1;
      }
      return customResult;
    });
    const onDocumentUndo = vi.fn(() => {
      options.onDocumentUndoImpl?.();
    });

    const render = async () => {
      await act(async () => {
        root!.render(
          <LivingEditor
            lectureId={lectureId}
            revision={hydrateGen}
            hydrateGeneration={hydrateGen}
            forceSyncNonce={forceSyncNonce}
            canDocumentUndo={true}
            onDocumentUndo={onDocumentUndo}
            blocks={blocks}
            pendingPatch={null}
            mode={mode}
            theme="light"
            activePlaybackMs={null}
            highlightedBlockId={null}
            onSeekAudio={vi.fn()}
            onEditBlock={onEditBlock}
            onLockBlock={onLockBlock}
            onDeleteBlock={onDeleteBlock}
          />,
        );
        await Promise.resolve();
      });
    };

    const getEditor = () => container!.querySelector<HTMLElement & { editor: Editor }>('.tiptap')!.editor;
    const clearBlockText = async (childIndex: number, advanceMs = 0) => {
      const editor = getEditor();
      let offset = 0;
      for (let i = 0; i < childIndex; i += 1) offset += editor.state.doc.child(i).nodeSize;
      const start = offset + 1;
      const end = start + editor.state.doc.child(childIndex).content.size;
      await act(async () => {
        editor.view.dispatch(editor.state.tr.delete(start, end));
        if (advanceMs > 0) vi.advanceTimersByTime(advanceMs);
      });
    };
    const pressBackspaceAt = async (pos: number, advanceMs = 0) => {
      const editor = getEditor();
      await act(async () => {
        editor.commands.setTextSelection(pos);
        editor.view.dom.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }),
        );
        if (advanceMs > 0) vi.advanceTimersByTime(advanceMs);
      });
    };

    return {
      render,
      getEditor,
      clearBlockText,
      pressBackspaceAt,
      onEditBlock,
      onLockBlock,
      onDeleteBlock,
      onDocumentUndo,
      getBlocks: () => blocks,
      setState: (next: { lectureId?: string; blocks?: NoteBlock[]; mode?: EditorMode; bumpForceSync?: boolean; bumpHydrate?: boolean }) => {
        if (next.lectureId !== undefined) lectureId = next.lectureId;
        if (next.blocks !== undefined) blocks = next.blocks;
        if (next.mode !== undefined) mode = next.mode;
        if (next.bumpHydrate) hydrateGen += 1;
        if (next.bumpForceSync) forceSyncNonce += 1;
      },
    };
  }

  it('deletes an empty Note callout via Backspace without locking the preceding bulletList or resurrecting on Finish', async () => {
    const h = createEditableSyncHarness({
      lectureId: 'lec_callout_del',
      initialBlocks: [
        makeBlock({ id: 'b_list', lectureId: 'lec_callout_del', sortKey: 'a0', type: 'bullet', contentMd: '- First item\n- Second item' }),
        makeBlock({ id: 'b_note', lectureId: 'lec_callout_del', sortKey: 'a1', type: 'callout', calloutKind: 'note', contentMd: 'Temporary note' }),
      ],
      applyHostEdit: true,
      applyHostDelete: true,
    });
    await h.render();
    const editor = h.getEditor();

    await h.clearBlockText(1);
    expect(editor.state.doc.child(1).type.name).toBe('callout');
    expect(editor.state.doc.child(1).content.size).toBe(0);

    await h.pressBackspaceAt(editor.state.doc.child(0).nodeSize + 1, 500);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.child(0).attrs.blockId).toBe('b_list');
    expect(editor.state.selection.$from.parent.textContent).toBe('Second item');
    expect(editor.state.selection.$from.parentOffset).toBe('Second item'.length);
    expect(h.onDeleteBlock).toHaveBeenCalledTimes(1);
    expect(h.onDeleteBlock).toHaveBeenCalledWith('lec_callout_del', 'b_note');
    expect(h.onEditBlock).not.toHaveBeenCalled();
    expect(h.onLockBlock).not.toHaveBeenCalledWith('lec_callout_del', 'b_list');
    expect(editor.state.doc.child(0).attrs.status).toBe('stable');

    h.setState({ mode: 'live' });
    await h.render();
    expect(container!.querySelector('[data-block-id="b_note"]')).toBeNull();
    expect(container!.querySelector('[data-block-id="b_list"]')?.getAttribute('data-block-status')).toBe('stable');
  });

  it('ignores untouched neighbor blocks on joinBackward delete and does not resurrect on Finish before async delete settles', async () => {
    const h = createEditableSyncHarness({
      lectureId: 'lec_jb',
      initialBlocks: [
        makeBlock({ id: 'b_list_jb', lectureId: 'lec_jb', sortKey: 'a0', type: 'bullet', contentMd: '- Alpha\n- Beta' }),
        makeBlock({ id: 'b_note_jb', lectureId: 'lec_jb', sortKey: 'a1', type: 'callout', calloutKind: 'note', contentMd: 'Clear then joinBackward' }),
      ],
      applyHostEdit: true,
      applyHostDelete: false,
    });
    await h.render();
    const editor = h.getEditor();

    await h.clearBlockText(1, 320);
    expect(h.onEditBlock).toHaveBeenCalledWith(expect.objectContaining({ blockId: 'b_note_jb', contentMd: '' }));
    await h.render();
    h.onEditBlock.mockClear();
    h.onLockBlock.mockClear();

    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 1);
      editor.commands.joinBackward();
      vi.advanceTimersByTime(320);
    });

    expect(h.onDeleteBlock).toHaveBeenCalledWith('lec_jb', 'b_note_jb');
    expect(h.onLockBlock).not.toHaveBeenCalledWith('lec_jb', 'b_list_jb');
    expect(h.onEditBlock).not.toHaveBeenCalledWith(expect.objectContaining({ blockId: 'b_list_jb' }));
    expect(editor.state.doc.child(0).attrs.status).toBe('stable');

    h.setState({ mode: 'live' });
    await h.render();
    expect(container!.querySelector('[data-block-id="b_note_jb"]')).toBeNull();
    expect(container!.querySelector('[data-block-id="b_list_jb"]')?.getAttribute('data-block-status')).toBe('stable');
  });

  it('deletes empty callout after atom blocks and preserves blockId when converting a sole empty callout to paragraph (HIGH-1B)', async () => {
    const h = createEditableSyncHarness({
      lectureId: 'lec_atom_callout',
      initialBlocks: [
        makeBlock({ id: 'b_above', lectureId: 'lec_atom_callout', sortKey: 'a0', contentMd: 'Above divider' }),
        makeBlock({ id: 'b_div', lectureId: 'lec_atom_callout', sortKey: 'a1', type: 'divider', contentMd: '' }),
        makeBlock({ id: 'b_note_after_div', lectureId: 'lec_atom_callout', sortKey: 'a2', type: 'callout', calloutKind: 'note', contentMd: '' }),
      ],
    });
    await h.render();
    const editor = h.getEditor();
    const calloutInnerPos = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 1;

    await h.pressBackspaceAt(calloutInnerPos, 320);
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.selection.$from.parent.textContent).toBe('Above divider');
    expect(editor.state.selection.$from.parentOffset).toBe('Above divider'.length);
    expect(h.onDeleteBlock).toHaveBeenCalledWith('lec_atom_callout', 'b_note_after_div');
    expect(h.onLockBlock).not.toHaveBeenCalled();
    expect(h.onEditBlock).not.toHaveBeenCalled();

    // Sole empty callout converts to paragraph preserving blockId so subsequent typing persists cleanly
    h.onDeleteBlock.mockClear();
    h.onEditBlock.mockClear();
    h.setState({
      lectureId: 'lec_sole_callout',
      blocks: [makeBlock({ id: 'b_sole_callout', lectureId: 'lec_sole_callout', sortKey: 'a0', type: 'callout', calloutKind: 'note', contentMd: '' })],
    });
    await h.render();

    await h.pressBackspaceAt(1, 320);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
    expect(editor.state.doc.child(0).attrs.blockId).toBe('b_sole_callout');
    expect(h.onDeleteBlock).not.toHaveBeenCalled();
    expect(h.onEditBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ lectureId: 'lec_sole_callout', blockId: 'b_sole_callout', type: 'paragraph', contentMd: '' }),
    );

    h.onEditBlock.mockClear();
    await act(async () => {
      editor.view.dispatch(editor.state.tr.insertText('My important exam notes', 1));
      vi.advanceTimersByTime(320);
    });
    expect(h.onEditBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ lectureId: 'lec_sole_callout', blockId: 'b_sole_callout', type: 'paragraph', contentMd: 'My important exam notes' }),
    );
  });

  it('routes Ctrl+Z after keyboard block delete to onDocumentUndo so restored blocks persist across Finish (HIGH-1A)', async () => {
    const initialBlocks = [
      makeBlock({ id: 'b_keep', lectureId: 'lec_undo_del', sortKey: 'a0', type: 'bullet', contentMd: '- Keep item' }),
      makeBlock({ id: 'b_del', lectureId: 'lec_undo_del', sortKey: 'a1', type: 'callout', calloutKind: 'note', contentMd: '' }),
    ];
    let restoredSnapshot = [...initialBlocks];
    const h = createEditableSyncHarness({
      lectureId: 'lec_undo_del',
      initialBlocks,
      applyHostEdit: true,
      applyHostDelete: true,
      onDocumentUndoImpl: () => {
        h.setState({ blocks: restoredSnapshot, bumpForceSync: true, bumpHydrate: true });
      },
    });
    await h.render();
    const editor = h.getEditor();

    await h.pressBackspaceAt(editor.state.doc.child(0).nodeSize + 1);
    expect(h.onDeleteBlock).toHaveBeenCalledWith('lec_undo_del', 'b_del');
    await h.render();
    h.onEditBlock.mockClear();

    // Ctrl+Z / undo re-introduces deleted b_del -> routes to onDocumentUndo without doomed onEditBlock on b_del
    await act(async () => {
      expect(editor.commands.undo()).toBe(true);
      vi.advanceTimersByTime(320);
    });
    expect(h.onDocumentUndo).toHaveBeenCalledTimes(1);
    expect(h.onEditBlock).not.toHaveBeenCalledWith(expect.objectContaining({ blockId: 'b_del' }));

    // Host forceSyncNonce restores b_del; subsequent edits persist and survive Finish
    await h.render();
    await act(async () => {
      const calloutInner = editor.state.doc.child(0).nodeSize + 1;
      editor.view.dispatch(editor.state.tr.insertText('Restored note', calloutInner));
      vi.advanceTimersByTime(320);
    });
    expect(h.onEditBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ blockId: 'b_del', type: 'callout', contentMd: 'Restored note' }),
    );

    h.setState({ mode: 'live' });
    await h.render();
    expect(container!.querySelector('[data-block-id="b_del"]')?.textContent).toContain('Restored note');
  });

  it('flushes receiving block synchronously before deleting absorbed block on cross-block Backspace merge (HIGH-1C)', async () => {
    const callOrder: string[] = [];
    const h = createEditableSyncHarness({
      lectureId: 'lec_merge',
      initialBlocks: [
        makeBlock({ id: 'b1_merge', lectureId: 'lec_merge', sortKey: 'a0', contentMd: 'Intro.' }),
        makeBlock({ id: 'b2_merge', lectureId: 'lec_merge', sortKey: 'a1', contentMd: 'Key equation' }),
      ],
      applyHostEdit: true,
      applyHostDelete: true,
      onEditImpl: (payload) => callOrder.push(`edit:${payload.blockId}:${payload.contentMd}`),
      onDeleteImpl: (_lec, blockId) => callOrder.push(`delete:${blockId}`),
      onDocumentUndoImpl: () => callOrder.push('undo'),
    });
    await h.render();
    const editor = h.getEditor();

    // Backspace at offset 0 of b2_merge merges its text into b1_merge synchronously (before any 280ms timer!)
    await h.pressBackspaceAt(editor.state.doc.child(0).nodeSize + 1);
    expect(callOrder).toEqual(['edit:b1_merge:Intro.Key equation', 'delete:b2_merge']);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.child(0).textContent).toBe('Intro.Key equation');

    // Undo of merge awaits onDocumentUndo strictly BEFORE reverting b1_merge
    callOrder.length = 0;
    await act(async () => {
      expect(editor.commands.undo()).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.onDocumentUndo).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['undo', 'edit:b1_merge:Intro.']);
  });

  it('restores Backspace-merge and multi-block deletes cleanly via real BrowserLiveHostLink + DocumentHistoryStore without text duplication or lost blocks (R2-HIGH-1)', async () => {
    vi.useRealTimers();
    const store = new NotebookStore({ seedDemo: false });
    const created = store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB' });
    const courseId = created.id;
    const lec = store.createLecture(courseId, 'Merge Undo Lecture');
    store.updateLecture(lec.id, { status: 'COMPLETED', endedAt: 2000 });
    store.setBlocks(lec.id, [
      makeBlock({ id: 'b1_int', lectureId: lec.id, sortKey: 'a0', contentMd: 'Intro.' }),
      makeBlock({ id: 'b2_int', lectureId: lec.id, sortKey: 'a1', contentMd: 'Key equation' }),
      makeBlock({ id: 'b3_int', lectureId: lec.id, sortKey: 'a2', contentMd: 'Conclusion' }),
    ]);

    const link = new BrowserLiveHostLink({ store });
    const runtime = createHostRuntime(link);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const flushAsync = async (ticks = 6) => {
      for (let i = 0; i < ticks; i += 1) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
      }
    };

    try {
      await act(async () => {
        root!.render(
          <I18nProvider>
            <ToastProvider>
              <HostRuntimeProvider runtime={runtime}>
                <WorkspaceShell />
              </HostRuntimeProvider>
            </ToastProvider>
          </I18nProvider>,
        );
      });
      await flushAsync();
      await act(async () => {
        await runtime.submit('notebook.selectLecture', { lectureId: lec.id });
      });
      await flushAsync();

      const sessionLink = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.includes('Merge Undo Lecture'),
      );
      if (sessionLink) {
        await act(async () => {
          sessionLink.click();
        });
        await flushAsync();
      }

      const editBtn = container.querySelector<HTMLButtonElement>('[data-testid="edit-notes-toggle"]');
      expect(editBtn).not.toBeNull();
      await act(async () => {
        editBtn!.click();
      });
      await flushAsync();

      const getEditor = () =>
        container!.querySelector<HTMLElement & { editor: Editor }>('.tiptap')!.editor;

      // 1. Cross-block Backspace merge (b2_int into b1_int), then Ctrl+Z undo via real DocumentHistoryStore
      await act(async () => {
        const ed = getEditor();
        ed.commands.setTextSelection(ed.state.doc.child(0).nodeSize + 1);
        ed.view.dom.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }),
        );
      });
      await flushAsync();
      expect(store.getBlocks(lec.id).map((b) => [b.id, b.contentMd])).toEqual([
        ['b1_int', 'Intro.Key equation'],
        ['b3_int', 'Conclusion'],
      ]);

      await act(async () => {
        expect(getEditor().commands.undo()).toBe(true);
      });
      await flushAsync();

      // Exact original blocks restored with ZERO text duplication and clean history (no corrupt Entry #3)
      expect(store.getBlocks(lec.id).map((b) => [b.id, b.contentMd])).toEqual([
        ['b1_int', 'Intro.'],
        ['b2_int', 'Key equation'],
        ['b3_int', 'Conclusion'],
      ]);
      expect(getEditor().state.doc.childCount).toBe(3);
      expect(runtime.documentHistory?.getState(lec.id).canUndo).toBe(false);

      // 2. Multi-block deletion ([b2_int, b3_int] in one transaction), then Ctrl+Z restores BOTH blocks
      await act(async () => {
        const ed = getEditor();
        const b1End = ed.state.doc.child(0).nodeSize;
        ed.view.dispatch(ed.state.tr.delete(b1End, ed.state.doc.content.size));
      });
      await flushAsync();
      expect(store.getBlocks(lec.id).map((b) => b.id)).toEqual(['b1_int']);

      await act(async () => {
        expect(getEditor().commands.undo()).toBe(true);
      });
      await flushAsync();
      expect(store.getBlocks(lec.id).map((b) => [b.id, b.contentMd])).toEqual([
        ['b1_int', 'Intro.'],
        ['b2_int', 'Key equation'],
        ['b3_int', 'Conclusion'],
      ]);
      expect(getEditor().state.doc.childCount).toBe(3);

      // 3. Mixed restore + delete history transaction forwards BOTH restoredBlockIds and deletedBlockIds
      const restoreSpy = vi.fn();
      const mixEditor = createLivingEditor({
        element: document.createElement('div'),
        blocks: [
          makeBlock({ id: 'b_a', lectureId: 'lec_mix', sortKey: 'a0', contentMd: 'Alpha' }),
          makeBlock({ id: 'b_b', lectureId: 'lec_mix', sortKey: 'a1', contentMd: 'Beta' }),
        ],
        editable: true,
        onSeekAudio: vi.fn(),
      });
      const ctrl = new BlockEditSyncController({
        getLectureId: () => 'lec_mix',
        getHydratedLectureId: () => 'lec_mix',
        getMode: () => 'edit',
        getOnEditBlock: () => vi.fn(),
        isBlockDeletedOnHost: (_lec, id) => id === 'b_c',
        getOnRestoreDeletedBlocks: () => restoreSpy,
      });
      const cNode = mixEditor.state.schema.nodes.paragraph!.create(
        { blockId: 'b_c', sortKey: 'a2', status: 'stable', revision: 1 },
        mixEditor.state.schema.text('Gamma'),
      );
      const bStart = mixEditor.state.doc.child(0).nodeSize;
      const mixTr = mixEditor.state.tr
        .replaceWith(bStart, mixEditor.state.doc.content.size, cNode)
        .setMeta('history$', { redo: false });
      mixEditor.view.dispatch(mixTr);
      ctrl.handleUpdate(mixEditor, mixTr);
      expect(restoreSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          lectureId: 'lec_mix',
          restoredBlockIds: ['b_c'],
          deletedBlockIds: ['b_b'],
        }),
      );
      mixEditor.destroy();
    } finally {
      runtime.dispose();
    }
  });

  it('defers block deletion while IME composing and rolls back explicitlyDeletedBlockIdsRef on failed delete (HIGH-1D)', async () => {
    const h = createEditableSyncHarness({
      lectureId: 'lec_ime_del',
      initialBlocks: [
        makeBlock({ id: 'b_keep_ime', lectureId: 'lec_ime_del', sortKey: 'a0', contentMd: 'First' }),
        makeBlock({ id: 'b_ime_del', lectureId: 'lec_ime_del', sortKey: 'a1', type: 'callout', calloutKind: 'note', contentMd: '' }),
      ],
      onDeleteImpl: () => Promise.resolve({ ok: false }),
    });
    await h.render();
    const editor = h.getEditor();
    const view = editor.view;

    // 1. Delete while view.composing === true (IME DOMObserver transaction) must NOT invoke onDeleteBlock immediately
    const deleteCalloutRange = async () => {
      const start = editor.state.doc.child(0).nodeSize;
      const end = start + editor.state.doc.child(1).nodeSize;
      await act(async () => {
        view.dispatch(editor.state.tr.delete(start, end));
      });
    };

    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });
    await deleteCalloutRange();
    expect(editor.state.doc.childCount).toBe(1);
    expect(h.onDeleteBlock).not.toHaveBeenCalled();

    // If IME restores the block before compositionend, onDeleteBlock is never called
    await act(async () => {
      expect(editor.commands.undo()).toBe(true);
    });
    expect(editor.state.doc.childCount).toBe(2);
    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
      vi.advanceTimersByTime(60);
    });
    expect(h.onDeleteBlock).not.toHaveBeenCalled();

    // 2. Delete again while composing and keep deleted past compositionend -> onDeleteBlock fires after compositionend
    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });
    await deleteCalloutRange();
    expect(editor.state.doc.childCount).toBe(1);
    expect(h.onDeleteBlock).not.toHaveBeenCalled();

    Object.defineProperty(view, 'composing', { value: false, configurable: true });
    await act(async () => {
      view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(h.onDeleteBlock).toHaveBeenCalledTimes(1);
    expect(h.onDeleteBlock).toHaveBeenCalledWith('lec_ime_del', 'b_ime_del');

    // 3. Because onDeleteBlock resolved { ok: false }, explicitlyDeletedBlockIdsRef rolled back so Finish restores the persisted host block
    h.setState({ mode: 'live', bumpHydrate: true, blocks: [...h.getBlocks(), makeBlock({ id: 'b_extra', lectureId: 'lec_ime_del', sortKey: 'a2', contentMd: 'Extra' })] });
    await h.render();
    expect(container!.querySelector('[data-block-id="b_ime_del"]')).not.toBeNull();
  });

  it('continues to lock and sync real text edits, mark toggles, block type conversions, and undo/redo without firing onDeleteBlock', async () => {
    const h = createEditableSyncHarness({
      lectureId: 'lec_real_edit',
      initialBlocks: [makeBlock({ id: 'b_edit_real', lectureId: 'lec_real_edit', sortKey: 'a0', contentMd: 'Original text' })],
    });
    await h.render();
    const editor = h.getEditor();

    // 1. Text edit
    await act(async () => {
      editor.view.dispatch(editor.state.tr.insertText(' updated', editor.state.doc.child(0).nodeSize - 1));
      vi.advanceTimersByTime(320);
    });
    expect(h.onLockBlock).toHaveBeenCalledWith('lec_real_edit', 'b_edit_real');
    expect(h.onEditBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ lectureId: 'lec_real_edit', blockId: 'b_edit_real', type: 'paragraph', contentMd: 'Original text updated' }),
    );
    expect(editor.state.doc.child(0).attrs.status).toBe('user_locked');

    // 2. Inline mark edit (bold on "Original")
    h.onEditBlock.mockClear();
    await act(async () => {
      editor.commands.setTextSelection({ from: 1, to: 9 });
      editor.commands.toggleBold();
      vi.advanceTimersByTime(320);
    });
    expect(h.onEditBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ blockId: 'b_edit_real', type: 'paragraph', contentMd: '**Original** text updated' }),
    );

    // 3. Toolbar block type conversion (convertTopLevelBlockType) + atomic undo/redo
    h.onEditBlock.mockClear();
    await act(async () => {
      editor.commands.setTextSelection(2);
      expect(convertTopLevelBlockType(editor, 'h2')).toBe(true);
      vi.advanceTimersByTime(320);
    });
    expect(h.onEditBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ blockId: 'b_edit_real', type: 'h2', contentMd: '**Original** text updated' }),
    );

    h.onEditBlock.mockClear();
    await act(async () => {
      expect(editor.commands.undo()).toBe(true);
      vi.advanceTimersByTime(320);
    });
    expect(h.onEditBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ blockId: 'b_edit_real', type: 'paragraph', contentMd: '**Original** text updated' }),
    );

    h.onEditBlock.mockClear();
    await act(async () => {
      expect(editor.commands.redo()).toBe(true);
      vi.advanceTimersByTime(320);
    });
    expect(h.onEditBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ blockId: 'b_edit_real', type: 'h2', contentMd: '**Original** text updated' }),
    );

    // 4. StarterKit toggleBulletList (blockIdPreservation appendTransaction) keeps blockId without firing onDeleteBlock
    h.onEditBlock.mockClear();
    await act(async () => {
      editor.commands.setTextSelection(2);
      editor.commands.toggleBulletList();
      vi.advanceTimersByTime(320);
    });
    expect(editor.state.doc.child(0).type.name).toBe('bulletList');
    expect(editor.state.doc.child(0).attrs.blockId).toBe('b_edit_real');
    expect(h.onEditBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ blockId: 'b_edit_real', type: 'bullet', contentMd: '- **Original** text updated' }),
    );
    expect(h.onDeleteBlock).not.toHaveBeenCalled();
  });
});
