import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { PrivateBlockIds } from '../privateBlockIds';
import type { BlockType } from '../../bridge-client/types';
import { CustomButton, CustomTextarea, Icon, Popover } from '../../ui-primitives';
import { formatTimestampMs } from '../types';
import { RichInlineText } from '../visual/RichInlineText';
import { parseMarkdownTable, tableToCsv, type ParsedMarkdownTable } from '../visual/tableParser';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';
import { useEditorEditable } from './useEditorEditable';

export interface TableBlockNodeOptions {
  onSeekAudio: (audioStartMs: number) => void;
  onSlashPopoverDismiss?: (blockId: string) => void;
  onEditBlock?: (input: {
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }) => void;
}

function renderDataTable(table: ParsedMarkdownTable) {
  return (
    <table className="vn-table">
      <thead>
        <tr>
          {table.headers.map((header, colIdx) => (
            <th
              key={colIdx}
              scope="col"
              style={{ textAlign: table.alignments[colIdx] ?? 'left' }}
            >
              <RichInlineText text={header} />
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {table.rows.map((row, rowIdx) => (
          <tr key={rowIdx}>
            {table.headers.map((_header, colIdx) => (
              <td
                key={colIdx}
                style={{ textAlign: table.alignments[colIdx] ?? 'left' }}
              >
                <RichInlineText text={row[colIdx] ?? ''} />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TableBlockView({ node, editor, extension, updateAttributes }: NodeViewProps) {
  const markdown = String(node.attrs.markdown ?? '');
  const blockId = String(node.attrs.blockId ?? '');
  const isPrivate = useContext(PrivateBlockIds).has(blockId);
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const opts = extension.options as TableBlockNodeOptions;
  const dismissSlashPopover = () => opts.onSlashPopoverDismiss?.(blockId);
  const editable = useEditorEditable(editor);

  const [copiedKind, setCopiedKind] = useState<'csv' | 'md' | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [draft, setDraft] = useState(markdown);
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setDraft(markdown);
  }, [markdown]);

  useEffect(() => {
    if (!editable) {
      setPopoverOpen(false);
    }
  }, [editable]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const parsed = useMemo(() => parseMarkdownTable(markdown), [markdown]);
  const previewParsed = useMemo(
    () => (popoverOpen ? parseMarkdownTable(draft) : null),
    [popoverOpen, draft],
  );
  const formattedTs = formatTimestampMs(audioStartMs);

  const triggerCopy = (kind: 'csv' | 'md', text: string) => {
    if (isPrivate) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedKind(kind);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopiedKind(null);
      copyTimerRef.current = null;
    }, 1500);
  };

  const openEditor = () => {
    setDraft(markdown);
    setPopoverOpen(true);
  };

  const handleSave = () => {
    if (!previewParsed) return;
    updateAttributes({ markdown: draft });
    if (blockId) {
      opts.onEditBlock?.({
        blockId,
        type: 'paragraph',
        contentMd: draft,
        codeLang: null,
      });
    }
    setPopoverOpen(false);
  };

  const metaSummary = parsed
    ? `${parsed.rows.length} ${parsed.rows.length === 1 ? 'row' : 'rows'}, ${parsed.headers.length} ${parsed.headers.length === 1 ? 'col' : 'cols'}`
    : null;

  return (
    <NodeViewWrapper
      as="div"
      className="vn-block"
      data-block-id={blockId}
      data-block-status={status}
      data-audio-start-ms={String(audioStartMs)}
    >
      <div className="vn-block-content">
        <div className="vn-table-card">
          <div className="vn-table-header" data-vn-interactive="true">
            <div className="vn-table-meta">
              <Icon name="table" size={15} />
              <span className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                Table
              </span>
              {metaSummary ? (
                <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  {metaSummary}
                </span>
              ) : null}
            </div>
            <div className="vn-table-actions">
              {editable ? (
                <CustomButton
                  ref={editTriggerRef}
                  variant="ghost"
                  size="sm"
                  aria-label="Edit table"
                  onClick={openEditor}
                >
                  <Icon name="pencil" size={15} />
                  <span>Edit</span>
                </CustomButton>
              ) : null}
              {parsed ? (
                <CustomButton
                  variant="ghost"
                  size="sm"
                  aria-label="Copy CSV"
                  onClick={() => triggerCopy('csv', tableToCsv(parsed))}
                >
                  <Icon name={copiedKind === 'csv' ? 'check' : 'copy'} size={15} />
                  <span>{copiedKind === 'csv' ? 'Copied' : 'Copy CSV'}</span>
                </CustomButton>
              ) : null}
              <CustomButton
                variant="ghost"
                size="sm"
                aria-label="Copy Table"
                onClick={() => triggerCopy('md', markdown)}
              >
                <Icon name={copiedKind === 'md' ? 'check' : 'copy'} size={15} />
                <span>{copiedKind === 'md' ? 'Copied' : 'Copy Table'}</span>
              </CustomButton>
            </div>
          </div>

          {parsed ? (
            <div className="vn-table-scroll">{renderDataTable(parsed)}</div>
          ) : (
            <pre className="vn-table-fallback">{markdown}</pre>
          )}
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
        ariaLabel="Edit Table"
        align="end"
        className={isPrivate ? 'w-[520px] vn-private-note-surface' : 'w-[520px]'}
      >
        <div className="flex flex-col gap-3">
          <h3 className="m-0 text-[15px] font-semibold">Edit Table</h3>
          <CustomTextarea
            id={`table-body-${blockId}`}
            label="Table source"
            autoFocus
            monospace
            rows={6}
            spellCheck={false}
            autoCorrect="off"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            helperText="Use pipe (|) columns and a --- divider row."
          />
          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Preview
            </span>
            {previewParsed ? (
              <div className="vn-table-scroll vn-table-preview">
                {renderDataTable(previewParsed)}
              </div>
            ) : (
              <p className="m-0 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Enter a header row, a divider row (---), and at least one data row.
              </p>
            )}
          </div>
          <div className="flex items-center justify-end gap-2">
            <CustomButton variant="secondary" size="sm" onClick={() => {
              setPopoverOpen(false);
              dismissSlashPopover();
            }}>
              Cancel
            </CustomButton>
            <CustomButton
              variant="primary"
              size="sm"
              disabled={!previewParsed}
              onClick={() => {
                handleSave();
                dismissSlashPopover();
              }}
            >
              Done
            </CustomButton>
          </div>
        </div>
      </Popover>
    </NodeViewWrapper>
  );
}

export const TableBlockNode = Node.create<TableBlockNodeOptions>({
  name: 'tableBlock',
  group: 'block',
  atom: true,

  addOptions() {
    return {
      onSeekAudio: () => {},
    };
  },

  addAttributes() {
    return {
      markdown: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-markdown') ?? '',
        renderHTML: (attrs) => ({ 'data-markdown': String(attrs.markdown ?? '') }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-table-block]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-table-block': 'true' })];
  },

  addNodeView() {
    return createBlockIdGuardedNodeView(TableBlockView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
