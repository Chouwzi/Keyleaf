import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { useEffect, useReducer, useRef, useState, type MouseEvent } from 'react';
import { MAX_LIST_NESTING_DEPTH } from '../shared/noteFormatting';
import { CustomButton, Icon, Popover } from '../ui-primitives';
import {
  HIGHLIGHT_COLORS,
  isHighlightColor,
  type HighlightColor,
} from './extensions/HighlightMark';
import {
  convertTopLevelBlockType,
  getTopLevelBlockConversionState,
} from './sync/blockTypeConvert';

export interface EditFormattingBarProps {
  editor: Editor | null;
}

function countListItemAncestorsAt(
  resolvedPos: Editor['state']['selection']['$from'],
): number {
  let count = 0;
  for (let d = resolvedPos.depth; d >= 1; d -= 1) {
    if (resolvedPos.node(d).type.name === 'listItem') {
      count += 1;
    }
  }
  return count;
}

function findEnclosingListItem(
  resolvedPos: Editor['state']['selection']['$from'],
): ProseMirrorNode | null {
  for (let d = resolvedPos.depth; d >= 1; d -= 1) {
    const node = resolvedPos.node(d);
    if (node.type.name === 'listItem') {
      return node;
    }
  }
  return null;
}

function maxNestedListDepthInSubtree(listItemNode: ProseMirrorNode): number {
  let maxExtra = 0;
  listItemNode.forEach((child) => {
    if (child.type.name === 'bulletList' || child.type.name === 'orderedList') {
      child.forEach((li) => {
        const sub = 1 + maxNestedListDepthInSubtree(li);
        if (sub > maxExtra) {
          maxExtra = sub;
        }
      });
    }
  });
  return maxExtra;
}

export function countListItemAncestors(editor: Editor): number {
  return countListItemAncestorsAt(editor.state.selection.$from);
}

const HIGHLIGHT_LABELS: Record<HighlightColor, string> = {
  amber: 'Amber',
  blue: 'Blue',
  green: 'Green',
  rose: 'Rose',
  purple: 'Purple',
};

export function EditFormattingBar({ editor }: EditFormattingBarProps) {
  const [, forceRefresh] = useReducer((count: number) => count + 1, 0);
  const [selectedColor, setSelectedColor] = useState<HighlightColor>('amber');
  const [pickerOpen, setPickerOpen] = useState(false);
  const colorTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!editor) return;
    const handleUpdate = () => forceRefresh();
    editor.on('selectionUpdate', handleUpdate);
    editor.on('transaction', handleUpdate);
    return () => {
      editor.off('selectionUpdate', handleUpdate);
      editor.off('transaction', handleUpdate);
    };
  }, [editor]);

  if (!editor) return null;

  const isBold = editor.isActive('bold');
  const isItalic = editor.isActive('italic');
  const isUnderline = editor.isActive('underline');
  const isStrike = editor.isActive('strike');
  const isHighlight = editor.isActive('highlight');
  const {
    canConvert: canConvertBlock,
    canConvertToText,
    activeType: activeBlockType,
  } = getTopLevelBlockConversionState(editor);
  const isH2 = activeBlockType === 'h2';
  const isH3 = activeBlockType === 'h3';
  const isBullet = activeBlockType === 'bullet';
  const isNumbered = activeBlockType === 'numbered';
  const activeHighlightAttr = editor.getAttributes('highlight')?.color;
  const activeHighlightColor: HighlightColor = isHighlightColor(activeHighlightAttr)
    ? activeHighlightAttr
    : selectedColor;

  const { $from, $to, empty } = editor.state.selection;
  const fromListDepth = countListItemAncestors(editor);
  const toListDepth = empty ? fromListDepth : countListItemAncestorsAt($to);
  let minListDepth = Math.min(fromListDepth, toListDepth);
  const fromItem = fromListDepth > 0 ? findEnclosingListItem($from) : null;
  const toItem = empty ? fromItem : toListDepth > 0 ? findEnclosingListItem($to) : null;
  let effectiveMaxDepth = Math.max(
    fromListDepth + (fromItem ? maxNestedListDepthInSubtree(fromItem) : 0),
    toListDepth + (toItem ? maxNestedListDepthInSubtree(toItem) : 0),
  );
  if (!empty) {
    editor.state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (node.type.name === 'listItem') {
        // Skip strictly enclosing ancestor listItems that wrap the entire selection (only evaluate selected/crossed items).
        if (pos < $from.pos && pos + node.nodeSize > $to.pos) {
          return true;
        }
        const itemDepth = countListItemAncestorsAt(editor.state.doc.resolve(pos + 1));
        if (itemDepth > 0) {
          if (minListDepth > 0 && itemDepth < minListDepth) {
            minListDepth = itemDepth;
          }
          const subtreeMax = itemDepth + maxNestedListDepthInSubtree(node);
          if (subtreeMax > effectiveMaxDepth) {
            effectiveMaxDepth = subtreeMax;
          }
        }
      }
      return true;
    });
  }
  const canIndent =
    editor.can().sinkListItem('listItem') && effectiveMaxDepth < MAX_LIST_NESTING_DEPTH;
  const canOutdent = minListDepth >= 2 && editor.can().liftListItem('listItem');

  const preventFocusLoss = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
  };

  return (
    <div role="toolbar" aria-label="Text formatting" className="vn-edit-toolbar">
      <div className="vn-edit-toolbar-group">
        <CustomButton
          variant="icon"
          aria-label="Heading 2"
          title="Heading 2"
          aria-pressed={isH2}
          data-active={isH2 ? 'true' : undefined}
          disabled={!canConvertBlock || !canConvertToText}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => convertTopLevelBlockType(editor, 'h2')}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 12h8" />
            <path d="M4 18V6" />
            <path d="M12 18V6" />
            <path d="M21 18h-4c0-4 4-3 4-6 0-1.5-2-2.5-4-1" />
          </svg>
        </CustomButton>

        <CustomButton
          variant="icon"
          aria-label="Heading 3"
          title="Heading 3"
          aria-pressed={isH3}
          data-active={isH3 ? 'true' : undefined}
          disabled={!canConvertBlock || !canConvertToText}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => convertTopLevelBlockType(editor, 'h3')}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 12h8" />
            <path d="M4 18V6" />
            <path d="M12 18V6" />
            <path d="M17.5 10.5c1.7-1 3.5 0 3.5 1.5a2 2 0 0 1-2 2" />
            <path d="M17 17.5c2 1.5 4 .3 4-1.5a2 2 0 0 0-2-2" />
          </svg>
        </CustomButton>

        <CustomButton
          variant="icon"
          aria-label="Bullet list"
          title="Bullet list"
          aria-pressed={isBullet}
          data-active={isBullet ? 'true' : undefined}
          disabled={!canConvertBlock || (isBullet && !canConvertToText)}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => convertTopLevelBlockType(editor, 'bullet')}
        >
          <Icon name="list" size={16} />
        </CustomButton>

        <CustomButton
          variant="icon"
          aria-label="Numbered list"
          title="Numbered list"
          aria-pressed={isNumbered}
          data-active={isNumbered ? 'true' : undefined}
          disabled={!canConvertBlock || (isNumbered && !canConvertToText)}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => convertTopLevelBlockType(editor, 'numbered')}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="10" y1="6" x2="21" y2="6" />
            <line x1="10" y1="12" x2="21" y2="12" />
            <line x1="10" y1="18" x2="21" y2="18" />
            <path d="M4 6h1v4" />
            <path d="M4 10h2" />
            <path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1" />
          </svg>
        </CustomButton>

        <span className="vn-edit-toolbar-sep" aria-hidden="true" />

        <CustomButton
          variant="icon"
          aria-label="Bold"
          title="Bold"
          aria-pressed={isBold}
          data-active={isBold ? 'true' : undefined}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => editor.chain().focus().toggleBold().run()}
        >
          <Icon name="bold" size={16} />
        </CustomButton>

        <CustomButton
          variant="icon"
          aria-label="Italic"
          title="Italic"
          aria-pressed={isItalic}
          data-active={isItalic ? 'true' : undefined}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => editor.chain().focus().toggleItalic().run()}
        >
          <Icon name="italic" size={16} />
        </CustomButton>

        <CustomButton
          variant="icon"
          aria-label="Underline"
          title="Underline"
          aria-pressed={isUnderline}
          data-active={isUnderline ? 'true' : undefined}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => editor.chain().focus().toggleUnderline().run()}
        >
          <Icon name="underline" size={16} />
        </CustomButton>

        <CustomButton
          variant="icon"
          aria-label="Strikethrough"
          title="Strikethrough"
          aria-pressed={isStrike}
          data-active={isStrike ? 'true' : undefined}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => editor.chain().focus().toggleStrike().run()}
        >
          <Icon name="strikethrough" size={16} />
        </CustomButton>

        <span className="vn-edit-toolbar-sep" aria-hidden="true" />

        <CustomButton
          variant="icon"
          aria-label="Highlight"
          title="Highlight"
          aria-pressed={isHighlight}
          data-active={isHighlight ? 'true' : undefined}
          data-hl-active={isHighlight ? 'true' : undefined}
          className="vn-edit-toolbar-btn"
          style={
            isHighlight
              ? {
                  backgroundColor: `var(--hl-${activeHighlightColor}-bg)`,
                  color: 'var(--text-primary)',
                }
              : undefined
          }
          onMouseDown={preventFocusLoss}
          onClick={() =>
            editor.chain().focus().toggleHighlight({ color: activeHighlightColor }).run()
          }
        >
          <span className="flex flex-col items-center justify-center gap-0.5">
            <Icon name="highlighter" size={15} />
            <span
              aria-hidden="true"
              style={{
                width: '14px',
                height: '2.5px',
                borderRadius: '2px',
                backgroundColor: `var(--hl-${activeHighlightColor}-border)`,
              }}
            />
          </span>
        </CustomButton>

        <CustomButton
          ref={colorTriggerRef}
          variant="icon"
          aria-label="Highlight color"
          title="Highlight color"
          aria-haspopup="dialog"
          aria-expanded={pickerOpen}
          onMouseDown={preventFocusLoss}
          onClick={() => setPickerOpen((prev) => !prev)}
        >
          <Icon name="chevron-down" size={14} />
        </CustomButton>

        <span className="vn-edit-toolbar-sep" aria-hidden="true" />

        <CustomButton
          variant="icon"
          aria-label="Decrease indent"
          title="Decrease indent"
          disabled={!canOutdent}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => {
            if (!canOutdent) return;
            editor.chain().focus().liftListItem('listItem').run();
          }}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="7 8 3 12 7 16" />
            <line x1="21" y1="6" x2="11" y2="6" />
            <line x1="21" y1="12" x2="11" y2="12" />
            <line x1="21" y1="18" x2="11" y2="18" />
          </svg>
        </CustomButton>

        <CustomButton
          variant="icon"
          aria-label="Increase indent"
          title="Increase indent"
          disabled={!canIndent}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => {
            if (!canIndent) return;
            editor.chain().focus().sinkListItem('listItem').run();
          }}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="3 8 7 12 3 16" />
            <line x1="21" y1="6" x2="11" y2="6" />
            <line x1="21" y1="12" x2="11" y2="12" />
            <line x1="21" y1="18" x2="11" y2="18" />
          </svg>
        </CustomButton>
      </div>

      <Popover
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        anchorRef={colorTriggerRef}
        ariaLabel="Highlight colors"
        align="end"
        className="w-auto"
      >
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5">
            {HIGHLIGHT_COLORS.map((color) => {
              const isSelected = isHighlight && activeHighlightColor === color;
              return (
                <CustomButton
                  key={color}
                  variant="icon"
                  aria-label={`${HIGHLIGHT_LABELS[color]} highlight`}
                  title={`${HIGHLIGHT_LABELS[color]} highlight`}
                  aria-pressed={isSelected}
                  onMouseDown={preventFocusLoss}
                  onClick={() => {
                    setSelectedColor(color);
                    editor.chain().focus().toggleHighlight({ color }).run();
                    setPickerOpen(false);
                  }}
                >
                  <span
                    className="vn-hl-swatch"
                    style={{
                      backgroundColor: `var(--hl-${color}-bg)`,
                      borderColor: `var(--hl-${color}-border)`,
                      boxShadow: isSelected ? '0 0 0 2px var(--accent-text)' : undefined,
                    }}
                  />
                </CustomButton>
              );
            })}
          </div>
          {isHighlight ? (
            <CustomButton
              variant="ghost"
              size="sm"
              aria-label="Remove highlight"
              onMouseDown={preventFocusLoss}
              onClick={() => {
                editor.chain().focus().unsetHighlight().run();
                setPickerOpen(false);
              }}
            >
              <span>Remove highlight</span>
            </CustomButton>
          ) : null}
        </div>
      </Popover>
    </div>
  );
}
