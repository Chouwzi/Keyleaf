import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { PrivateBlockIds } from '../privateBlockIds';
import type { BlockType } from '../../bridge-client/types';
import { CustomButton, CustomTextarea, Icon, Popover } from '../../ui-primitives';
import { renderKatexSafe } from '../math/katexGate';
import { formatTimestampMs } from '../types';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';
import { useEditorEditable } from './useEditorEditable';

export interface MathBlockNodeOptions {
  onSeekAudio: (audioStartMs: number) => void;
  onSlashPopoverDismiss?: (blockId: string) => void;
  onEditBlock?: (input: {
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }) => void;
}

function MathBlockView({ node, editor, extension, updateAttributes }: NodeViewProps) {
  const latex = String(node.attrs.latex ?? '');
  const blockId = String(node.attrs.blockId ?? '');
  const isPrivate = useContext(PrivateBlockIds).has(blockId);
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const opts = extension.options as MathBlockNodeOptions;
  const dismissSlashPopover = () => opts.onSlashPopoverDismiss?.(blockId);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [draft, setDraft] = useState(latex);
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setDraft(latex);
  }, [latex]);

  const rendered = useMemo(() => renderKatexSafe(latex, true), [latex]);
  const preview = useMemo(() => renderKatexSafe(draft, true), [draft]);
  const formattedTs = formatTimestampMs(audioStartMs);
  const editable = useEditorEditable(editor);
  const canSave = preview.ok && draft.trim().length > 0;

  const openEditor = () => {
    setDraft(latex);
    setPopoverOpen(true);
  };

  const handleSave = () => {
    if (!preview.ok || draft.trim().length === 0) return;
    updateAttributes({ latex: draft });
    if (blockId) {
      opts.onEditBlock?.({
        blockId,
        type: 'math',
        contentMd: draft,
        codeLang: null,
      });
    }
    setPopoverOpen(false);
  };

  return (
    <NodeViewWrapper
      as="div"
      className="vn-block"
      data-block-id={blockId}
      data-block-status={status}
      data-audio-start-ms={String(audioStartMs)}
    >
      <div className="vn-block-content">
        <div className="vn-math-card flex items-center justify-between gap-3">
          <div
            data-vn-interactive={editable ? 'true' : undefined}
            className={
              editable
                ? 'min-w-0 flex-1 cursor-pointer overflow-x-auto py-1'
                : 'min-w-0 flex-1 overflow-x-auto py-1'
            }
            onClick={editable ? openEditor : undefined}
          >
            <div dangerouslySetInnerHTML={{ __html: rendered.html }} />
          </div>
          {editable ? (
            <CustomButton
              ref={editTriggerRef}
              variant="ghost"
              size="sm"
              aria-label="Edit math formula"
              onClick={openEditor}
            >
              <Icon name="pencil" size={16} />
              <span>Edit</span>
            </CustomButton>
          ) : null}
        </div>
      </div>

      <button
        type="button"
        contentEditable={false}
        className="vn-ts-chip"
        aria-label={`Play audio from ${formattedTs}`}
        onClick={() => opts.onSeekAudio(audioStartMs)}
      >
        {formattedTs}
      </button>

      <Popover
        open={popoverOpen}
        onClose={() => setPopoverOpen(false)}
        onEscapeDismiss={dismissSlashPopover}
        anchorRef={editTriggerRef}
        ariaLabel="Edit Math Formula"
        align="end"
        className={isPrivate ? 'w-[380px] vn-private-note-surface' : 'w-[380px]'}
      >
        <div className="flex flex-col gap-3">
          <h3 className="m-0 text-[15px] font-semibold">Edit Math Formula</h3>
          <CustomTextarea
            id={`math-formula-${blockId}`}
            label="Formula"
            autoFocus
            monospace
            rows={3}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            helperText="Example: O(n \log n) or \frac{a}{b}"
          />
          <div className="flex flex-col gap-1">
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Preview
            </span>
            <div
              className="min-h-[48px] overflow-x-auto rounded-lg px-3 py-2"
              style={{
                backgroundColor: 'var(--bg-sidebar)',
                border: '1px solid var(--border-hairline)',
              }}
              dangerouslySetInnerHTML={{ __html: preview.html }}
            />
            {!preview.ok && draft.trim().length > 0 ? (
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Check formula syntax
              </span>
            ) : null}
          </div>
          <div className="flex items-center justify-end gap-2">
            <CustomButton variant="secondary" size="sm" onClick={() => {
              setPopoverOpen(false);
              dismissSlashPopover();
            }}>
              Cancel
            </CustomButton>
            <CustomButton variant="primary" size="sm" disabled={!canSave} onClick={() => {
              handleSave();
              dismissSlashPopover();
            }}>
              Done
            </CustomButton>
          </div>
        </div>
      </Popover>
    </NodeViewWrapper>
  );
}

export const MathBlockNode = Node.create<MathBlockNodeOptions>({
  name: 'mathBlock',
  group: 'block',
  atom: true,

  addOptions() {
    return {
      onSeekAudio: () => {},
    };
  },

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-latex') ?? '',
        renderHTML: (attrs) => ({ 'data-latex': String(attrs.latex ?? '') }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-math-block]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-math-block': 'true' })];
  },

  addNodeView() {
    return createBlockIdGuardedNodeView(MathBlockView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
