import type { Editor } from '@tiptap/core';
import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { useI18n } from '../i18n';
import { CustomButton, Icon, Popover } from '../ui-primitives';
import { Tip, ToolbarExtras } from './ToolbarExtras';
import {
  HIGHLIGHT_COLORS,
  isHighlightColor,
  type HighlightColor,
} from './extensions/HighlightMark';

export type ToolbarDock = 'top' | 'bottom' | 'left' | 'right';

const DOCK_STORAGE_KEY = 'vn-toolbar-dock';
const DOCKS: readonly ToolbarDock[] = ['top', 'bottom', 'left', 'right'];

function readStoredDock(): ToolbarDock {
  try {
    const raw = window.localStorage.getItem(DOCK_STORAGE_KEY);
    if (raw && (DOCKS as readonly string[]).includes(raw)) return raw as ToolbarDock;
  } catch {
    /* storage unavailable */
  }
  return 'top';
}

const COMPACT_QUERY = '(max-width: 959px)';

/** True on phone/tablet widths (same breakpoint the workspace shell uses). */
export function useCompactToolbar(): boolean {
  const read = () =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(COMPACT_QUERY).matches
      : false;
  const [compact, setCompact] = useState<boolean>(read);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(COMPACT_QUERY);
    const onChange = () => setCompact(mql.matches);
    onChange();
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, []);
  return compact;
}

/**
 * Persisted dock edge of the formatting toolbar (survives page reloads).
 * On compact screens the toolbar is always a single top row; the stored
 * desktop choice is kept and restored when the window is wide again.
 */
export function useToolbarDock(): [ToolbarDock, (dock: ToolbarDock) => void] {
  const compact = useCompactToolbar();
  const [dock, setDockState] = useState<ToolbarDock>(readStoredDock);
  const setDock = useCallback((next: ToolbarDock) => {
    setDockState(next);
    try {
      window.localStorage.setItem(DOCK_STORAGE_KEY, next);
    } catch {
      /* storage unavailable */
    }
  }, []);
  return [compact ? 'top' : dock, setDock];
}

export interface EditFormattingBarProps {
  editor: Editor | null;
  dock?: ToolbarDock;
  onDockChange?: (dock: ToolbarDock) => void;
  /** Element whose edges the toolbar snaps to. Defaults to the toolbar's parent. */
  boundsRef?: { current: HTMLElement | null };
}

export function EditFormattingBar({
  editor,
  dock = 'top',
  onDockChange,
  boundsRef,
}: EditFormattingBarProps) {
  const { t } = useI18n();
  const [, forceRefresh] = useReducer((count: number) => count + 1, 0);
  const [selectedColor, setSelectedColor] = useState<HighlightColor>('amber');
  const [pickerOpen, setPickerOpen] = useState(false);
  const colorTriggerRef = useRef<HTMLButtonElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ dx: number; dy: number; w: number; h: number } | null>(null);
  const [dragPos, setDragPos] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
    target: ToolbarDock;
  } | null>(null);
  const compact = useCompactToolbar();
  const activeDock = dragPos ? dragPos.target : dock;
  const vertical = dock === 'left' || dock === 'right';

  const nearestDock = (clientX: number, clientY: number): ToolbarDock => {
    const bounds = (boundsRef?.current ?? barRef.current?.parentElement)?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return dock;
    const fx = (clientX - bounds.left) / bounds.width;
    const fy = (clientY - bounds.top) / bounds.height;
    const candidates: Array<[ToolbarDock, number]> = [
      ['left', fx],
      ['right', 1 - fx],
      ['top', fy],
      ['bottom', 1 - fy],
    ];
    candidates.sort((a, b) => a[1] - b[1]);
    // `candidates` always has four entries, but `noUncheckedIndexedAccess` needs proof.
    return candidates[0]?.[0] ?? 'left';
  };

  const onGripDown = (event: PointerEvent<HTMLSpanElement>) => {
    if (event.button !== 0 || !barRef.current) return;
    event.preventDefault();
    const rect = barRef.current.getBoundingClientRect();
    dragRef.current = { dx: 14, dy: 14, w: rect.width, h: rect.height };
    setDragPos({
      x: event.clientX - 14,
      y: event.clientY - 14,
      w: rect.width,
      h: rect.height,
      target: dock,
    });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* not supported */
    }
  };

  const onGripMove = (event: PointerEvent<HTMLSpanElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    setDragPos({
      x: event.clientX - drag.dx,
      y: event.clientY - drag.dy,
      w: drag.w,
      h: drag.h,
      target: nearestDock(event.clientX, event.clientY),
    });
  };

  const endDrag = (event: PointerEvent<HTMLSpanElement>, commit: boolean) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragPos(null);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* not supported */
    }
    if (!commit) return;
    onDockChange?.(nearestDock(event.clientX, event.clientY));
  };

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

  const preventFocusLoss = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
  };

  return (
    <>
    {dragPos ? (
      <div aria-hidden="true" className="vn-edit-toolbar-placeholder" data-dock={dock}
        style={{ width: vertical ? dragPos.w : undefined, height: vertical ? undefined : dragPos.h }} />
    ) : null}
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t('toolbar.label')}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      className="vn-edit-toolbar"
      data-dock={activeDock}
      data-compact={compact ? 'true' : undefined}
      data-dragging={dragPos ? 'true' : undefined}
      style={dragPos ? { position: 'fixed', left: dragPos.x, top: dragPos.y } : undefined}
    >
      <div className="vn-edit-toolbar-group">
        {compact ? null : (
        <button
          type="button"
          aria-label={t('toolbar.drag')}
          title={t('toolbar.drag')}
          className="vn-edit-toolbar-grip"
          onPointerDown={onGripDown}
          onPointerMove={onGripMove}
          onPointerUp={(event) => endDrag(event, true)}
          onPointerCancel={(event) => endDrag(event, false)}
        >
          <Icon name="grip-vertical" size={14} />
        </button>
        )}
        <Tip name={t('toolbar.bold')} text={t('toolbar.bold.tip')}>
        <CustomButton
          variant="icon"
          aria-label={t('toolbar.bold')}
          aria-pressed={isBold}
          data-active={isBold ? 'true' : undefined}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => editor.chain().focus().toggleBold().run()}
        >
          <Icon name="bold" size={16} />
        </CustomButton>
        </Tip>

        <Tip name={t('toolbar.italic')} text={t('toolbar.italic.tip')}>
        <CustomButton
          variant="icon"
          aria-label={t('toolbar.italic')}
          aria-pressed={isItalic}
          data-active={isItalic ? 'true' : undefined}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => editor.chain().focus().toggleItalic().run()}
        >
          <Icon name="italic" size={16} />
        </CustomButton>
        </Tip>

        <Tip name={t('toolbar.underline')} text={t('toolbar.underline.tip')}>
        <CustomButton
          variant="icon"
          aria-label={t('toolbar.underline')}
          aria-pressed={isUnderline}
          data-active={isUnderline ? 'true' : undefined}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => editor.chain().focus().toggleUnderline().run()}
        >
          <Icon name="underline" size={16} />
        </CustomButton>
        </Tip>

        <Tip name={t('toolbar.strike')} text={t('toolbar.strike.tip')}>
        <CustomButton
          variant="icon"
          aria-label={t('toolbar.strike')}
          aria-pressed={isStrike}
          data-active={isStrike ? 'true' : undefined}
          className="vn-edit-toolbar-btn"
          onMouseDown={preventFocusLoss}
          onClick={() => editor.chain().focus().toggleStrike().run()}
        >
          <Icon name="strikethrough" size={16} />
        </CustomButton>
        </Tip>

        <span className="vn-edit-toolbar-sep" aria-hidden="true" />

        <Tip name={t('toolbar.highlight')} text={t('toolbar.highlight.tip')}>
        <CustomButton
          variant="icon"
          aria-label={t('toolbar.highlight')}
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
        </Tip>

        <Tip name={t('toolbar.highlightColor')} text={t('toolbar.highlightColor.tip')}>
        <CustomButton
          ref={colorTriggerRef}
          variant="icon"
          aria-label={t('toolbar.highlightColor')}
          aria-haspopup="dialog"
          aria-expanded={pickerOpen}
          onMouseDown={preventFocusLoss}
          onClick={() => setPickerOpen((prev) => !prev)}
        >
          <Icon name="chevron-down" size={14} />
        </CustomButton>
        </Tip>
        <ToolbarExtras editor={editor} />
      </div>

      <Popover
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        anchorRef={colorTriggerRef}
        ariaLabel={t('toolbar.highlightColors')}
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
                  aria-label={t('toolbar.hlSuffix', { color: t(`toolbar.hl.${color}`) })}
                  title={t('toolbar.hlSuffix', { color: t(`toolbar.hl.${color}`) })}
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
              aria-label={t('toolbar.removeHighlight')}
              onMouseDown={preventFocusLoss}
              onClick={() => {
                editor.chain().focus().unsetHighlight().run();
                setPickerOpen(false);
              }}
            >
              <span>{t('toolbar.removeHighlight')}</span>
            </CustomButton>
          ) : null}
        </div>
      </Popover>
    </div>
    </>
  );
}
