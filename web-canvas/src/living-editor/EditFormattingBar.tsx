import type { Editor } from '@tiptap/core';
import { useEffect, useReducer, useRef, useState, type MouseEvent } from 'react';
import { CustomButton, Icon, Popover } from '../ui-primitives';
import {
  canIndentListSelection,
  canOutdentListSelection,
  countListItemAncestorsAt,
} from './extensions/blockSchema';
import {
  HIGHLIGHT_COLORS,
  isHighlightColor,
  type HighlightColor,
} from './extensions/HighlightMark';

export interface EditFormattingBarProps {
  editor: Editor | null;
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
  const activeHighlightAttr = editor.getAttributes('highlight')?.color;
  const activeHighlightColor: HighlightColor = isHighlightColor(activeHighlightAttr)
    ? activeHighlightAttr
    : selectedColor;

  const canIndent = canIndentListSelection(editor);
  const canOutdent = canOutdentListSelection(editor);

  const preventFocusLoss = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
  };

  return (
    <div role="toolbar" aria-label="Text formatting" className="vn-edit-toolbar">
      <div className="vn-edit-toolbar-group">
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
