import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { PrivateBlockIds } from '../privateBlockIds';
import { CustomButton, CustomTextarea, Popover } from '../../ui-primitives';
import { renderKatexSafe } from '../math/katexGate';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';
import { useEditorEditable } from './useEditorEditable';

function InlineMathView({ node, editor, getPos, updateAttributes }: NodeViewProps) {
  const privateIds = useContext(PrivateBlockIds);
  const position = getPos();
  const resolved = typeof position === 'number' && position >= 0 && position <= editor.state.doc.content.size
    ? editor.state.doc.resolve(position) : null;
  const block = resolved && resolved.depth >= 1 ? resolved.node(1) : null;
  const isPrivate = privateIds.has(String(block?.attrs.blockId ?? ''));
  const latex = String(node.attrs.latex ?? '');
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [draft, setDraft] = useState(latex);
  const spanRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setDraft(latex);
  }, [latex]);

  const rendered = useMemo(() => renderKatexSafe(latex, false), [latex]);
  const preview = useMemo(() => renderKatexSafe(draft, false), [draft]);
  const editable = useEditorEditable(editor);
  const canSave = preview.ok && draft.trim().length > 0;

  const handleSave = () => {
    if (!preview.ok || draft.trim().length === 0) return;
    updateAttributes({ latex: draft });
    setPopoverOpen(false);
  };

  if (!editable) {
    return (
      <NodeViewWrapper as="span" className="vn-inline-math">
        <span dangerouslySetInnerHTML={{ __html: rendered.html }} />
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper as="span" className="vn-inline-math vn-inline-math--editable">
      <span
        className="vn-inline-math-sizer"
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: rendered.html }}
      />
      <button
        ref={spanRef}
        type="button"
        aria-label="Edit math formula"
        onClick={() => {
          setDraft(latex);
          setPopoverOpen(true);
        }}
        className="vn-inline-math-hit min-h-[44px] min-w-[44px]"
      >
        <span
          className="vn-inline-math-visual"
          dangerouslySetInnerHTML={{ __html: rendered.html }}
        />
      </button>

      <Popover
        open={popoverOpen}
        onClose={() => setPopoverOpen(false)}
        anchorRef={spanRef}
        ariaLabel="Edit Math Formula"
        align="start"
        className={isPrivate ? 'w-[340px] vn-private-note-surface' : 'w-[340px]'}
      >
        <div className="flex flex-col gap-3">
          <h3 className="m-0 text-[15px] font-semibold">Edit Math Formula</h3>
          <CustomTextarea
            id="inline-math-formula"
            label="Formula"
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
              className="min-h-[40px] rounded-lg px-3 py-2"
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
            <CustomButton variant="secondary" size="sm" onClick={() => setPopoverOpen(false)}>
              Cancel
            </CustomButton>
            <CustomButton variant="primary" size="sm" disabled={!canSave} onClick={handleSave}>
              Done
            </CustomButton>
          </div>
        </div>
      </Popover>
    </NodeViewWrapper>
  );
}

export const InlineMathNode = Node.create({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,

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
    return [{ tag: 'span[data-inline-math]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-inline-math': 'true' })];
  },

  addNodeView() {
    return ReactNodeViewRenderer(InlineMathView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
