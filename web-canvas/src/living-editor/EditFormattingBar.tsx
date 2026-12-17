import type { Editor } from '@tiptap/core';
import { useEffect, useReducer, useRef, useState, type MouseEvent } from 'react';
import { useI18n } from '../i18n';
import { ColorPicker, CustomButton, Icon, Popover, Tooltip } from '../ui-primitives';
import {
  canIndentListSelection,
  canOutdentListSelection,
  countListItemAncestorsAt,
} from './extensions/blockSchema';
import {
  HIGHLIGHT_COLORS,
  isCustomHighlightHex,
  isHighlightColor,
  normalizeHighlightColor,
  resolveHighlightCssColors,
  type HighlightColor,
  type PresetHighlightColor,
} from './extensions/HighlightMark';
import {
  convertTopLevelBlockType,
  getTopLevelBlockConversionState,
} from './sync/blockTypeConvert';
import { ToolbarExtras } from './ToolbarExtras';

export interface EditFormattingBarProps {
  editor: Editor | null;
  onFinishEditing?: () => void;
  canDocumentUndo?: boolean;
  canDocumentRedo?: boolean;
  onDocumentUndo?: () => void;
  onDocumentRedo?: () => void;
  orientation?: 'inline' | 'vertical' | 'floating';
  popoverPlacement?: 'bottom' | 'top' | 'left' | 'right';
  popoverOffsetPx?: number;
  onPopoverOpenChange?: (open: boolean) => void;
  finishEditingLabel?: string;
  finishEditingTestId?: string;
}

export function countListItemAncestors(editor: Editor): number {
  return countListItemAncestorsAt(editor.state.selection.$from);
}

const HIGHLIGHT_LABELS: Record<PresetHighlightColor, string> = {
  amber: 'Amber',
  blue: 'Blue',
  green: 'Green',
  rose: 'Rose',
  purple: 'Purple',
};

const DEFAULT_CUSTOM_HIGHLIGHT_HEX = '#5823CD';

export function EditFormattingBar({
  editor,
  onFinishEditing,
  canDocumentUndo = false,
  canDocumentRedo = false,
  onDocumentUndo,
  onDocumentRedo,
  orientation = 'inline',
  popoverPlacement,
  popoverOffsetPx,
  onPopoverOpenChange,
  finishEditingLabel,
  finishEditingTestId,
}: EditFormattingBarProps) {
  const { t } = useI18n();
  const [, forceRefresh] = useReducer((count: number) => count + 1, 0);
  const [selectedColor, setSelectedColor] = useState<HighlightColor>('amber');
  const [customHex, setCustomHex] = useState<string>(DEFAULT_CUSTOM_HIGHLIGHT_HEX);
  const [brushMode, setBrushMode] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [customPickerOpen, setCustomPickerOpen] = useState(false);
  const [extrasPopoverOpen, setExtrasPopoverOpen] = useState(false);
  const colorTriggerRef = useRef<HTMLButtonElement | null>(null);
  const customTriggerRef = useRef<HTMLButtonElement | null>(null);
  const swatchesPanelRef = useRef<HTMLDivElement | null>(null);
  const brushModeRef = useRef(brushMode);
  brushModeRef.current = brushMode;
  const selectedColorRef = useRef(selectedColor);
  selectedColorRef.current = selectedColor;
  const pickerOpenRef = useRef(pickerOpen);
  pickerOpenRef.current = pickerOpen;
  const customPickerOpenRef = useRef(customPickerOpen);
  customPickerOpenRef.current = customPickerOpen;
  const dragStartedInEditorRef = useRef(false);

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

  useEffect(() => {
    if (!pickerOpen) {
      setCustomPickerOpen(false);
    }
  }, [pickerOpen]);

  useEffect(() => {
    onPopoverOpenChange?.(pickerOpen || customPickerOpen || extrasPopoverOpen);
  }, [customPickerOpen, extrasPopoverOpen, onPopoverOpenChange, pickerOpen]);

  useEffect(() => {
    return () => {
      onPopoverOpenChange?.(false);
    };
  }, [onPopoverOpenChange]);

  const brushCssBg = resolveHighlightCssColors(selectedColor).bg;

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const dom = editor.view.dom;
    if (!brushMode) {
      dom.classList.remove('vn-brush-mode');
      dom.style.removeProperty('--vn-brush-bg');
      dragStartedInEditorRef.current = false;
      return;
    }

    dom.classList.add('vn-brush-mode');
    dom.style.setProperty('--vn-brush-bg', brushCssBg);

    const isInteractiveTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      return Boolean(target.closest('button, input, textarea, [contenteditable="false"]'));
    };

    const handleDragStart = (event: MouseEvent | globalThis.PointerEvent | globalThis.MouseEvent) => {
      if (!brushModeRef.current || editor.isDestroyed) return;
      if ('button' in event && event.button !== 0) return;
      if (isInteractiveTarget(event.target)) return;
      dragStartedInEditorRef.current = true;
    };

    const applyBrushStroke = () => {
      if (!dragStartedInEditorRef.current || !brushModeRef.current || editor.isDestroyed) return;
      dragStartedInEditorRef.current = false;

      const docSize = editor.state.doc.content.size;
      let { from, to } = editor.state.selection;

      if (typeof window !== 'undefined') {
        const domSel = window.getSelection();
        if (domSel && !domSel.isCollapsed && domSel.rangeCount > 0) {
          const range = domSel.getRangeAt(0);
          const startEl =
            range.startContainer instanceof Element
              ? range.startContainer
              : range.startContainer.parentElement;
          const endEl =
            range.endContainer instanceof Element
              ? range.endContainer
              : range.endContainer.parentElement;
          if (
            dom.contains(range.startContainer) &&
            dom.contains(range.endContainer) &&
            !startEl?.closest('[contenteditable="false"]') &&
            !endEl?.closest('[contenteditable="false"]')
          ) {
            try {
              const startPos = Math.max(
                0,
                Math.min(docSize, editor.view.posAtDOM(range.startContainer, range.startOffset)),
              );
              const endPos = Math.max(
                0,
                Math.min(docSize, editor.view.posAtDOM(range.endContainer, range.endOffset)),
              );
              if (startPos !== endPos) {
                from = Math.min(startPos, endPos);
                to = Math.max(startPos, endPos);
              }
            } catch {
              // Fall back to ProseMirror's tracked selection
            }
          }
        }
      }

      if (from < to) {
        editor
          .chain()
          .focus()
          .setTextSelection({ from, to })
          .setHighlight({ color: selectedColorRef.current })
          .setTextSelection(to)
          .run();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pickerOpenRef.current && !customPickerOpenRef.current) {
        event.preventDefault();
        setBrushMode(false);
      }
    };

    dom.addEventListener('pointerdown', handleDragStart);
    dom.addEventListener('mousedown', handleDragStart);
    window.addEventListener('pointerup', applyBrushStroke);
    window.addEventListener('mouseup', applyBrushStroke);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      dom.removeEventListener('pointerdown', handleDragStart);
      dom.removeEventListener('mousedown', handleDragStart);
      window.removeEventListener('pointerup', applyBrushStroke);
      window.removeEventListener('mouseup', applyBrushStroke);
      window.removeEventListener('keydown', handleKeyDown);
      dom.classList.remove('vn-brush-mode');
      dom.style.removeProperty('--vn-brush-bg');
      dragStartedInEditorRef.current = false;
    };
  }, [editor, brushMode, brushCssBg]);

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
  const activeHighlightColor: HighlightColor = brushMode
    ? selectedColor
    : isHighlightColor(activeHighlightAttr)
      ? normalizeHighlightColor(activeHighlightAttr)
      : selectedColor;
  const activeCss = resolveHighlightCssColors(activeHighlightColor);
  const isHighlightVisualActive = isHighlight || brushMode;
  const isCustomActive = isHighlightVisualActive && isCustomHighlightHex(activeHighlightColor);
  const displayedCustomHex = isCustomHighlightHex(activeHighlightColor)
    ? activeHighlightColor
    : customHex;
  const customCss = resolveHighlightCssColors(normalizeHighlightColor(displayedCustomHex));

  const canIndent = canIndentListSelection(editor);
  const canOutdent = canOutdentListSelection(editor);
  const canEditorUndo = editor.can().undo();
  const canEditorRedo = editor.can().redo();
  const canUndo = canEditorUndo || canDocumentUndo;
  const canRedo = canEditorRedo || canDocumentRedo;

  const handleUndoClick = () => {
    setBrushMode(false);
    if (editor.can().undo()) {
      editor.chain().focus().undo().run();
    } else if (canDocumentUndo && onDocumentUndo) {
      onDocumentUndo();
    }
  };

  const handleRedoClick = () => {
    setBrushMode(false);
    if (editor.can().redo()) {
      editor.chain().focus().redo().run();
    } else if (canDocumentRedo && onDocumentRedo) {
      onDocumentRedo();
    }
  };

  const preventFocusLoss = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
  };

  const handleCustomColorChange = (nextHex: string) => {
    const normalized = normalizeHighlightColor(nextHex);
    setCustomHex(nextHex);
    setSelectedColor(normalized);
    if (!editor.state.selection.empty) {
      editor.chain().setHighlight({ color: normalized }).run();
    } else {
      setBrushMode(true);
    }
  };

  const resolvedPopoverPlacement =
    popoverPlacement ??
    (orientation === 'vertical' ? 'left' : orientation === 'floating' ? 'top' : 'bottom');
  const resolvedTooltipPlacement: 'top' | 'bottom' | 'left' | 'right' =
    orientation === 'vertical' ? 'left' : orientation === 'floating' ? 'top' : 'bottom';
  const showPrimaryPopoverArrow =
    resolvedPopoverPlacement === 'bottom' || resolvedPopoverPlacement === 'top';
  const isVertical = orientation === 'vertical';
  const isFloating = orientation === 'floating';
  const toolbarClassName = isVertical
    ? 'vn-edit-toolbar vn-edit-toolbar--vertical select-none'
    : isFloating
      ? 'vn-edit-toolbar vn-edit-toolbar--floating select-none'
      : 'vn-edit-toolbar select-none';
  const groupClassName = isVertical
    ? 'vn-edit-toolbar-group kl-edit-rail-scroll'
    : isFloating
      ? 'vn-edit-toolbar-group kl-scroll-fade-x'
      : 'vn-edit-toolbar-group';

  return (
    <div
      role="toolbar"
      aria-label="Text formatting"
      data-orientation={orientation}
      className={toolbarClassName}
      style={{ caretColor: 'transparent' }}
    >
      <div className="vn-edit-toolbar-shell">
        <div className={groupClassName}>
        <Tooltip
          content={`${t('toolbar.undo')} - ${t('toolbar.undo.tip')}`}
          placement={resolvedTooltipPlacement}
          disabled={!canUndo}
        >
          <CustomButton
            variant="icon"
            data-testid="edit-toolbar-undo"
            aria-label={t('toolbar.undo')}
            disabled={!canUndo}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={handleUndoClick}
          >
            <Icon name="undo" size={16} />
          </CustomButton>
        </Tooltip>

        <Tooltip
          content={`${t('toolbar.redo')} - ${t('toolbar.redo.tip')}`}
          placement={resolvedTooltipPlacement}
          disabled={!canRedo}
        >
          <CustomButton
            variant="icon"
            data-testid="edit-toolbar-redo"
            aria-label={t('toolbar.redo')}
            disabled={!canRedo}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={handleRedoClick}
          >
            <Icon name="redo" size={16} />
          </CustomButton>
        </Tooltip>

        <span className="vn-edit-toolbar-sep" aria-hidden="true" />

        <Tooltip content="Heading 2" placement={resolvedTooltipPlacement}>
          <CustomButton
            variant="icon"
            aria-label="Heading 2"
            aria-pressed={isH2}
            data-active={isH2 ? 'true' : undefined}
            disabled={!canConvertBlock || !canConvertToText}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              setBrushMode(false);
              convertTopLevelBlockType(editor, 'h2');
            }}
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
        </Tooltip>

        <Tooltip content="Heading 3" placement={resolvedTooltipPlacement}>
          <CustomButton
            variant="icon"
            aria-label="Heading 3"
            aria-pressed={isH3}
            data-active={isH3 ? 'true' : undefined}
            disabled={!canConvertBlock || !canConvertToText}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              setBrushMode(false);
              convertTopLevelBlockType(editor, 'h3');
            }}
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
        </Tooltip>

        <Tooltip content="Bullet list" placement={resolvedTooltipPlacement}>
          <CustomButton
            variant="icon"
            aria-label="Bullet list"
            aria-pressed={isBullet}
            data-active={isBullet ? 'true' : undefined}
            disabled={!canConvertBlock || (isBullet && !canConvertToText)}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              setBrushMode(false);
              convertTopLevelBlockType(editor, 'bullet');
            }}
          >
            <Icon name="list" size={16} />
          </CustomButton>
        </Tooltip>

        <Tooltip content="Numbered list" placement={resolvedTooltipPlacement}>
          <CustomButton
            variant="icon"
            aria-label="Numbered list"
            aria-pressed={isNumbered}
            data-active={isNumbered ? 'true' : undefined}
            disabled={!canConvertBlock || (isNumbered && !canConvertToText)}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              setBrushMode(false);
              convertTopLevelBlockType(editor, 'numbered');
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
              <line x1="10" y1="6" x2="21" y2="6" />
              <line x1="10" y1="12" x2="21" y2="12" />
              <line x1="10" y1="18" x2="21" y2="18" />
              <path d="M4 6h1v4" />
              <path d="M4 10h2" />
              <path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1" />
            </svg>
          </CustomButton>
        </Tooltip>

        <span className="vn-edit-toolbar-sep" aria-hidden="true" />

        <Tooltip content="Bold" placement={resolvedTooltipPlacement}>
          <CustomButton
            variant="icon"
            aria-label="Bold"
            aria-pressed={isBold}
            data-active={isBold ? 'true' : undefined}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              setBrushMode(false);
              editor.chain().focus().toggleBold().run();
            }}
          >
            <Icon name="bold" size={16} />
          </CustomButton>
        </Tooltip>

        <Tooltip content="Italic" placement={resolvedTooltipPlacement}>
          <CustomButton
            variant="icon"
            aria-label="Italic"
            aria-pressed={isItalic}
            data-active={isItalic ? 'true' : undefined}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              setBrushMode(false);
              editor.chain().focus().toggleItalic().run();
            }}
          >
            <Icon name="italic" size={16} />
          </CustomButton>
        </Tooltip>

        <Tooltip content="Underline" placement={resolvedTooltipPlacement}>
          <CustomButton
            variant="icon"
            aria-label="Underline"
            aria-pressed={isUnderline}
            data-active={isUnderline ? 'true' : undefined}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              setBrushMode(false);
              editor.chain().focus().toggleUnderline().run();
            }}
          >
            <Icon name="underline" size={16} />
          </CustomButton>
        </Tooltip>

        <Tooltip content="Strikethrough" placement={resolvedTooltipPlacement}>
          <CustomButton
            variant="icon"
            aria-label="Strikethrough"
            aria-pressed={isStrike}
            data-active={isStrike ? 'true' : undefined}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              setBrushMode(false);
              editor.chain().focus().toggleStrike().run();
            }}
          >
            <Icon name="strikethrough" size={16} />
          </CustomButton>
        </Tooltip>

        <span className="vn-edit-toolbar-sep" aria-hidden="true" />

        <Tooltip
          content={brushMode ? 'Highlighting (drag text, Esc to stop)' : 'Highlight'}
          placement={resolvedTooltipPlacement}
        >
          <CustomButton
            variant="icon"
            aria-label="Highlight"
            aria-pressed={isHighlightVisualActive}
            data-active={isHighlightVisualActive ? 'true' : undefined}
            data-hl-active={isHighlightVisualActive ? 'true' : undefined}
            data-brush-active={brushMode ? 'true' : undefined}
            className="vn-edit-toolbar-btn"
            style={
              isHighlightVisualActive
                ? {
                    backgroundColor: activeCss.bg,
                    color: 'var(--text-primary)',
                    boxShadow: brushMode ? `inset 0 0 0 1.5px ${activeCss.border}` : undefined,
                  }
                : undefined
            }
            onMouseDown={preventFocusLoss}
            onClick={() => {
              if (brushMode) {
                setBrushMode(false);
                return;
              }
              if (!editor.state.selection.empty) {
                editor.chain().focus().toggleHighlight({ color: activeHighlightColor }).run();
                return;
              }
              setSelectedColor(activeHighlightColor);
              setBrushMode(true);
            }}
          >
            <span className="flex flex-col items-center justify-center gap-0.5">
              <Icon name="highlighter" size={15} />
              <span
                aria-hidden="true"
                style={{
                  width: '14px',
                  height: '2.5px',
                  borderRadius: '2px',
                  backgroundColor: activeCss.border,
                }}
              />
            </span>
          </CustomButton>
        </Tooltip>

        <Tooltip content="Highlight color" placement={resolvedTooltipPlacement} disabled={pickerOpen}>
          <CustomButton
            ref={colorTriggerRef}
            variant="icon"
            aria-label="Highlight color"
            aria-haspopup="dialog"
            aria-expanded={pickerOpen}
            onMouseDown={preventFocusLoss}
            onClick={() => setPickerOpen((prev) => !prev)}
          >
            <Icon name="chevron-down" size={14} />
          </CustomButton>
        </Tooltip>

        <span className="vn-edit-toolbar-sep" aria-hidden="true" />

        <Tooltip content="Decrease indent" placement={resolvedTooltipPlacement} disabled={!canOutdent}>
          <CustomButton
            variant="icon"
            aria-label="Decrease indent"
            disabled={!canOutdent}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              if (!canOutdent) return;
              setBrushMode(false);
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
        </Tooltip>

        <Tooltip content="Increase indent" placement={resolvedTooltipPlacement} disabled={!canIndent}>
          <CustomButton
            variant="icon"
            aria-label="Increase indent"
            disabled={!canIndent}
            className="vn-edit-toolbar-btn"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              if (!canIndent) return;
              setBrushMode(false);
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
        </Tooltip>

        <ToolbarExtras
          editor={editor}
          popoverPlacement={resolvedPopoverPlacement}
          popoverOffsetPx={popoverOffsetPx}
          tooltipPlacement={resolvedTooltipPlacement}
          onPopoverOpenChange={setExtrasPopoverOpen}
        />
        </div>
        {onFinishEditing ? (
          isVertical ? (
            <div className="vn-edit-toolbar-done">
              <span className="vn-edit-toolbar-sep" aria-hidden="true" />
              <Tooltip content={finishEditingLabel ?? t('toolbar.finishEditing')} placement="left">
                <button
                  type="button"
                  data-testid={finishEditingTestId ?? 'desktop-edit-done'}
                  aria-label={finishEditingLabel ?? t('toolbar.finishEditing')}
                  onMouseDown={preventFocusLoss}
                  onClick={onFinishEditing}
                  className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                >
                  <span
                    className="inline-flex size-9 items-center justify-center rounded-full transition-colors duration-150 hover:opacity-90"
                    style={{
                      backgroundColor: 'var(--accent)',
                      color: 'var(--on-accent)',
                    }}
                  >
                    <Icon name="check" size={16} />
                  </span>
                </button>
              </Tooltip>
            </div>
          ) : isFloating ? (
            <div className="vn-edit-toolbar-done">
              <span
                aria-hidden="true"
                className="mx-1 h-5 w-px shrink-0"
                style={{ backgroundColor: 'var(--border-hairline)' }}
              />
              <button
                type="button"
                data-testid={finishEditingTestId ?? 'edit-notes-toggle'}
                aria-label={finishEditingLabel ?? 'Done editing'}
                aria-pressed="true"
                onMouseDown={preventFocusLoss}
                onClick={onFinishEditing}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent px-0.5"
              >
                <span
                  className="inline-flex h-[40px] items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold transition-colors duration-150 hover:opacity-90"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--on-accent)',
                  }}
                >
                  <Icon name="check" size={14} />
                  <span>{t('toolbar.done')}</span>
                </span>
              </button>
            </div>
          ) : (
            <div className="vn-edit-toolbar-done">
              <span
                aria-hidden="true"
                className="mx-1 h-5 w-px shrink-0"
                style={{ backgroundColor: 'var(--border-hairline)' }}
              />
              <button
                type="button"
                data-testid={finishEditingTestId ?? 'edit-notes-toggle'}
                aria-label={finishEditingLabel ?? 'Done editing'}
                aria-pressed="true"
                onMouseDown={preventFocusLoss}
                onClick={onFinishEditing}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent px-0.5"
              >
                <span
                  className="inline-flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[12.5px] font-semibold transition-colors duration-150 hover:opacity-90"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--on-accent)',
                  }}
                >
                  <Icon name="check" size={13} />
                  <span>{t('toolbar.done')}</span>
                </span>
              </button>
            </div>
          )
        ) : null}
      </div>

      <Popover
        open={pickerOpen}
        onClose={() => {
          setCustomPickerOpen(false);
          setPickerOpen(false);
        }}
        anchorRef={colorTriggerRef}
        ariaLabel="Highlight colors"
        align="center"
        placement={resolvedPopoverPlacement}
        offsetPx={popoverOffsetPx}
        showArrow={showPrimaryPopoverArrow}
        className="w-auto"
      >
        <div
          ref={swatchesPanelRef}
          className="flex flex-col gap-2 select-none"
          style={{ caretColor: 'transparent' }}
        >
          <div className="flex items-center gap-1">
            {HIGHLIGHT_COLORS.map((color) => {
              const isSelected = isHighlightVisualActive && activeHighlightColor === color;
              const swatchCss = resolveHighlightCssColors(color);
              return (
                <Tooltip key={color} content={`${HIGHLIGHT_LABELS[color]} highlight`} placement="top">
                  <button
                    type="button"
                    aria-label={`${HIGHLIGHT_LABELS[color]} highlight`}
                    aria-pressed={isSelected}
                    data-selected={isSelected ? 'true' : undefined}
                    onMouseDown={preventFocusLoss}
                    onClick={() => {
                      setSelectedColor(color);
                      setCustomPickerOpen(false);
                      if (!editor.state.selection.empty) {
                        editor.chain().focus().toggleHighlight({ color }).run();
                      } else {
                        setBrushMode(true);
                      }
                    }}
                    className="kl-swatch-trigger inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 focus:outline-none focus-visible:outline-none"
                  >
                    <span
                      className="vn-hl-swatch kl-swatch-dot"
                      style={{
                        backgroundColor: swatchCss.swatchBg,
                        borderColor: swatchCss.swatchBorder,
                        boxShadow: isSelected
                          ? `0 0 0 2px var(--bg-elevated), 0 0 0 4px ${swatchCss.ring}`
                          : undefined,
                      }}
                    />
                  </button>
                </Tooltip>
              );
            })}

            <Tooltip content="Custom color" placement="top" disabled={customPickerOpen}>
              <button
                ref={customTriggerRef}
                type="button"
                aria-label="Custom highlight color"
                aria-haspopup="dialog"
                aria-expanded={customPickerOpen}
                aria-pressed={isCustomActive}
                data-selected={isCustomActive ? 'true' : undefined}
                onMouseDown={preventFocusLoss}
                onClick={() => setCustomPickerOpen((prev) => !prev)}
                className="kl-swatch-trigger inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 focus:outline-none focus-visible:outline-none"
              >
                <span
                  className="vn-hl-swatch kl-swatch-dot kl-swatch-rainbow"
                  style={{
                    border: 0,
                    boxShadow: isCustomActive
                      ? `inset 0 0 0 1px rgba(15, 23, 42, 0.08), 0 0 0 2px var(--bg-elevated), 0 0 0 4px ${customCss.ring}`
                      : 'inset 0 0 0 1px rgba(15, 23, 42, 0.1)',
                  }}
                />
              </button>
            </Tooltip>
          </div>

          {isHighlight ? (
            <div
              className="pt-1.5"
              style={{ borderTop: '1px solid var(--border-hairline)' }}
            >
              <CustomButton
                variant="ghost"
                size="sm"
                className="w-full"
                aria-label="Remove highlight"
                onMouseDown={preventFocusLoss}
                onClick={() => {
                  editor.chain().focus().unsetHighlight().run();
                  setBrushMode(false);
                  setCustomPickerOpen(false);
                  setPickerOpen(false);
                }}
              >
                <span>Remove highlight</span>
              </CustomButton>
            </div>
          ) : null}
        </div>
      </Popover>

      <Popover
        open={pickerOpen && customPickerOpen}
        onClose={() => setCustomPickerOpen(false)}
        anchorRef={swatchesPanelRef}
        arrowAnchorRef={customTriggerRef}
        ariaLabel="Color Picker"
        align="center"
        placement={resolvedPopoverPlacement === 'top' ? 'top' : 'bottom'}
        showArrow
        floating
        className="w-auto p-3.5"
      >
        <ColorPicker
          value={displayedCustomHex}
          onChange={handleCustomColorChange}
          showAlpha
        />
      </Popover>
    </div>
  );
}
