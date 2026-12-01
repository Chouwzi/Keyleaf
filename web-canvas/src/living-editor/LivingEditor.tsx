import { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useRef, useState } from 'react';
import type { AppTheme, BlockType, NoteBlock } from '../bridge-client/types';
import { CustomButton, Icon } from '../ui-primitives';
import { AudioBookmarkNode } from './extensions/AudioBookmarkNode';
import { BlockSchemaExtension } from './extensions/blockSchema';
import { CalloutNode } from './extensions/CalloutNode';
import { CodeBlockNode } from './extensions/CodeBlockNode';
import { InlineMathNode } from './extensions/InlineMathNode';
import { MathBlockNode } from './extensions/MathBlockNode';
import { createStarterExtension } from './extensions/starterConfig';
import { TelexGuardExtension } from './extensions/telexGuard';
import { DiffEngine } from './motion/diffEngine';
import { ScrollAnchorController } from './scroll/scrollAnchor';
import {
  deleteBlockFromEditor,
  extractBlockContentMd,
  findBlockRange,
  findPrecedingBlockId,
  insertBlockIntoEditor,
  noteBlocksToDoc,
  updateBlockInEditor,
} from './sync/blockMapper';
import type { LivingEditorProps } from './types';

function computeBlocksSignature(lectureId: string | null, blocks: NoteBlock[]): string {
  return `${lectureId ?? ''}:${blocks.map((b) => `${b.id}:${b.revision}:${b.contentMd}`).join('|')}`;
}

export interface CreateLivingEditorOptions {
  element?: HTMLElement;
  blocks: NoteBlock[];
  editable: boolean;
  theme?: AppTheme;
  onSeekAudio: (audioStartMs: number) => void;
  onEditBlock?: (input: {
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }) => void;
}

export function buildLivingEditorExtensions(options: {
  onSeekAudio: (audioStartMs: number) => void;
  getTheme: () => AppTheme;
  onEditBlock?: CreateLivingEditorOptions['onEditBlock'];
}) {
  return [
    createStarterExtension(),
    BlockSchemaExtension.configure({
      onSeekAudio: options.onSeekAudio,
    }),
    TelexGuardExtension,
    InlineMathNode,
    MathBlockNode.configure({
      onSeekAudio: options.onSeekAudio,
      onEditBlock: options.onEditBlock,
    }),
    CodeBlockNode.configure({
      onSeekAudio: options.onSeekAudio,
      getTheme: options.getTheme,
      onEditBlock: options.onEditBlock,
    }),
    CalloutNode.configure({
      onSeekAudio: options.onSeekAudio,
    }),
    AudioBookmarkNode.configure({
      onSeekAudio: options.onSeekAudio,
    }),
  ];
}

export function createLivingEditor(options: CreateLivingEditorOptions): Editor {
  return new Editor({
    element: options.element,
    editable: options.editable,
    content: noteBlocksToDoc(options.blocks),
    extensions: buildLivingEditorExtensions({
      onSeekAudio: options.onSeekAudio,
      getTheme: () => options.theme ?? 'light',
      onEditBlock: options.onEditBlock,
    }),
  });
}

export function LivingEditor({
  lectureId,
  hydrateGeneration,
  blocks,
  pendingPatch,
  mode,
  theme,
  activePlaybackMs,
  highlightedBlockId,
  onSeekAudio,
  onEditBlock,
  onSaveAnchor,
  onPatchConsumed,
}: LivingEditorProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const proseHostRef = useRef<HTMLDivElement | null>(null);
  const diffEngineRef = useRef<DiffEngine | null>(null);
  const scrollAnchorRef = useRef<ScrollAnchorController | null>(null);

  const [isPinned, setIsPinned] = useState(true);
  const lectureIdRef = useRef(lectureId);
  lectureIdRef.current = lectureId;

  const themeRef = useRef(theme);
  themeRef.current = theme;

  const onSeekRef = useRef(onSeekAudio);
  onSeekRef.current = onSeekAudio;

  const onEditRef = useRef(onEditBlock);
  onEditRef.current = onEditBlock;

  const modeRef = useRef(mode);
  modeRef.current = mode;

  const editDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedLectureRef = useRef<string | null | undefined>(undefined);
  const hydratedGenRef = useRef<number | undefined>(undefined);
  const blocksSignatureRef = useRef<string>('');
  const appliedPatchRevisionRef = useRef<number>(-1);

  const editor = useEditor({
    editable: mode === 'edit',
    content: noteBlocksToDoc(blocks),
    extensions: buildLivingEditorExtensions({
      onSeekAudio: (ms) => {
        if (lectureIdRef.current) {
          onSeekRef.current(lectureIdRef.current, ms);
        }
      },
      getTheme: () => themeRef.current,
      onEditBlock: (input) => {
        if (lectureIdRef.current) {
          onEditRef.current?.({
            lectureId: lectureIdRef.current,
            ...input,
          });
        }
      },
    }),
    onUpdate: ({ editor: ed, transaction }) => {
      if (ed.view.composing) return;
      if (modeRef.current !== 'edit' || !lectureIdRef.current) return;
      if (transaction.getMeta('addToHistory') === false) return;
      const { from } = ed.state.selection;
      const resolved = ed.state.doc.resolve(Math.min(from, ed.state.doc.content.size));
      const topNode = resolved.depth >= 1 ? resolved.node(1) : null;
      const blockId = topNode?.attrs?.blockId ? String(topNode.attrs.blockId) : null;
      if (!blockId || !topNode) return;

      const extracted = extractBlockContentMd(topNode);
      const targetLectureId = lectureIdRef.current;
      if (editDebounceRef.current) {
        clearTimeout(editDebounceRef.current);
      }
      editDebounceRef.current = setTimeout(() => {
        onEditRef.current?.({
          lectureId: targetLectureId,
          blockId,
          type: extracted.type,
          contentMd: extracted.contentMd,
          codeLang: extracted.codeLang,
        });
      }, 280);
    },
  });

  // Sync editable state and notify NodeViews immediately
  useEffect(() => {
    if (!editor) return;
    editor.setEditable(mode === 'edit', false);
    const tr = editor.state.tr.setMeta('editableChange', mode).setMeta('addToHistory', false);
    editor.view.dispatch(tr);
  }, [editor, mode]);

  // Force nodeViews re-render when theme changes (Shiki Light <-> Dark)
  useEffect(() => {
    if (!editor) return;
    const tr = editor.state.tr.setMeta('themeChange', theme).setMeta('addToHistory', false);
    editor.view.dispatch(tr);
  }, [editor, theme]);

  // Initialize DiffEngine & ScrollAnchorController
  useEffect(() => {
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl) return;

    const engine = new DiffEngine({
      getContainer: () => proseHostRef.current,
    });
    diffEngineRef.current = engine;

    const anchorCtrl = new ScrollAnchorController({
      scrollElement: scrollEl,
      onPinnedChange: setIsPinned,
      onSaveAnchor: (blockId) => {
        if (lectureIdRef.current) {
          onSaveAnchor?.(lectureIdRef.current, blockId);
        }
      },
    });
    scrollAnchorRef.current = anchorCtrl;

    return () => {
      engine.dispose();
      diffEngineRef.current = null;
      anchorCtrl.dispose();
      scrollAnchorRef.current = null;
    };
  }, [onSaveAnchor]);

  // Hydrate full document ONLY on lectureId or hydrateGeneration changes (never during/after ApplyPatchOps)
  useEffect(() => {
    if (!editor) return;
    const sig = computeBlocksSignature(lectureId, blocks);

    if (hydratedLectureRef.current === undefined) {
      hydratedLectureRef.current = lectureId;
      hydratedGenRef.current = hydrateGeneration;
      blocksSignatureRef.current = sig;
      scrollAnchorRef.current?.refreshObservedBlocks();
      return;
    }

    if (hydratedLectureRef.current !== lectureId) {
      diffEngineRef.current?.dispose();
      hydratedLectureRef.current = lectureId;
      hydratedGenRef.current = hydrateGeneration;
      blocksSignatureRef.current = sig;
      appliedPatchRevisionRef.current = -1;
      editor.commands.setContent(noteBlocksToDoc(blocks), { emitUpdate: false });
      setIsPinned(true);
      scrollAnchorRef.current?.refreshObservedBlocks();
      return;
    }

    if (hydrateGeneration !== undefined) {
      if (hydrateGeneration === hydratedGenRef.current) return;
      hydratedGenRef.current = hydrateGeneration;
      if (pendingPatch || sig === blocksSignatureRef.current) return;
      blocksSignatureRef.current = sig;
      if (modeRef.current === 'live') {
        editor.commands.setContent(noteBlocksToDoc(blocks), { emitUpdate: false });
        scrollAnchorRef.current?.notifyContentMutated(true);
      }
      return;
    }

    if (pendingPatch || sig === blocksSignatureRef.current) return;
    blocksSignatureRef.current = sig;
    if (modeRef.current === 'live') {
      editor.commands.setContent(noteBlocksToDoc(blocks), { emitUpdate: false });
      scrollAnchorRef.current?.notifyContentMutated(true);
    }
  }, [editor, lectureId, hydrateGeneration, blocks, pendingPatch]);

  // Apply incremental 120Hz DiffEngine patches
  useEffect(() => {
    if (!editor || !pendingPatch) return;
    if (pendingPatch.lectureId !== lectureId) {
      onPatchConsumed?.(pendingPatch.revision);
      return;
    }
    if (appliedPatchRevisionRef.current === pendingPatch.revision) {
      onPatchConsumed?.(pendingPatch.revision);
      return;
    }
    appliedPatchRevisionRef.current = pendingPatch.revision;
    blocksSignatureRef.current = computeBlocksSignature(lectureId, blocks);

    const engine = diffEngineRef.current;
    for (const delta of pendingPatch.mutations) {
      switch (delta.type) {
        case 'insert': {
          if (engine) {
            engine.animateInsert(delta.block.id, () => {
              insertBlockIntoEditor(editor, delta.block, delta.afterBlockId);
            });
          } else {
            insertBlockIntoEditor(editor, delta.block, delta.afterBlockId);
          }
          scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
          break;
        }
        case 'update': {
          updateBlockInEditor(editor, delta.block);
          scrollAnchorRef.current?.refreshObservedBlocks();
          break;
        }
        case 'retract': {
          if (engine) {
            engine.animateRetract(delta.blockId, () => {
              deleteBlockFromEditor(editor, delta.blockId);
              scrollAnchorRef.current?.refreshObservedBlocks();
            });
          } else {
            deleteBlockFromEditor(editor, delta.blockId);
          }
          break;
        }
        case 'replace': {
          const existing = findBlockRange(editor.state.doc, delta.retractedBlockId);
          const initialPreceding = findPrecedingBlockId(editor.state.doc, delta.retractedBlockId);
          if (engine && existing) {
            engine.animateRetract(delta.retractedBlockId, () => {
              const currentPreceding = findPrecedingBlockId(
                editor.state.doc,
                delta.retractedBlockId,
              );
              const { found, prevBlockId } = currentPreceding.found
                ? currentPreceding
                : initialPreceding;
              deleteBlockFromEditor(editor, delta.retractedBlockId);
              engine.animateInsert(delta.replacement.id, () => {
                insertBlockIntoEditor(editor, delta.replacement, prevBlockId, {
                  prependIfNull: found && prevBlockId === null,
                });
              });
              scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
            });
          } else {
            deleteBlockFromEditor(editor, delta.retractedBlockId);
            insertBlockIntoEditor(editor, delta.replacement, initialPreceding.prevBlockId, {
              prependIfNull: initialPreceding.found && initialPreceding.prevBlockId === null,
            });
          }
          break;
        }
      }
    }

    onPatchConsumed?.(pendingPatch.revision);
  }, [editor, lectureId, blocks, pendingPatch, onPatchConsumed]);

  // Highlight active playback block & search target block
  useEffect(() => {
    const host = proseHostRef.current;
    if (!host) return;
    const blockEls = host.querySelectorAll<HTMLElement>('[data-block-id]');
    for (const el of blockEls) {
      const id = el.getAttribute('data-block-id');
      const block = blocks.find((b) => b.id === id);
      const isPlaybackMatch =
        activePlaybackMs !== null &&
        block !== undefined &&
        activePlaybackMs >= block.audioStartMs &&
        activePlaybackMs <= Math.max(block.audioEndMs, block.audioStartMs + 500);
      if (isPlaybackMatch) {
        el.setAttribute('data-active-playback', 'true');
      } else {
        el.removeAttribute('data-active-playback');
      }

      if (highlightedBlockId && id === highlightedBlockId) {
        el.setAttribute('data-search-highlight', 'true');
      } else {
        el.removeAttribute('data-search-highlight');
      }
    }
  }, [blocks, activePlaybackMs, highlightedBlockId]);

  useEffect(() => {
    if (!highlightedBlockId) return;
    scrollAnchorRef.current?.scrollToBlock(highlightedBlockId);
  }, [highlightedBlockId]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollContainerRef} className="vn-canvas-scroll flex-1">
        <div ref={proseHostRef} className="vn-editor-prose">
          <EditorContent editor={editor} />
        </div>
      </div>

      {!isPinned && mode === 'live' ? (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center"
          style={{ zIndex: 'var(--z-chrome)' }}
        >
          <div className="pointer-events-auto">
            <CustomButton
              variant="secondary"
              size="sm"
              onClick={() => scrollAnchorRef.current?.scrollToBottom('smooth')}
              style={{ boxShadow: 'var(--shadow-popover)' }}
            >
              <Icon name="arrow-down" size={16} />
              <span>Jump to live</span>
            </CustomButton>
          </div>
        </div>
      ) : null}
    </div>
  );
}
