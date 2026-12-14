import type { Editor } from '@tiptap/core';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { ColorPicker, Icon, Popover, Tooltip } from '../ui-primitives';
import {
  HIGHLIGHT_COLORS,
  isCustomHighlightHex,
  isHighlightColor,
  normalizeHighlightColor,
  resolveHighlightCssColors,
  type HighlightColor,
  type PresetHighlightColor,
} from './extensions/HighlightMark';

export interface EditorContextMenuProps {
  editor: Editor | null;
  enabled: boolean;
}

const HIGHLIGHT_LABELS: Record<PresetHighlightColor, string> = {
  amber: 'Amber',
  blue: 'Blue',
  green: 'Green',
  rose: 'Rose',
  purple: 'Purple',
};

const DEFAULT_CUSTOM_HIGHLIGHT_HEX = '#5823CD';

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = navigator.platform || navigator.userAgent || '';
  return /Mac|iPhone|iPad|iPod/i.test(platform);
}

function getSelectedPlainText(editor: Editor): string {
  const { from, to } = editor.state.selection;
  if (from >= to) return '';
  return editor.state.doc.textBetween(from, to, '\n');
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  try {
    return typeof document !== 'undefined' && document.execCommand('copy');
  } catch {
    return false;
  }
}

export function EditorContextMenu({ editor, enabled }: EditorContextMenuProps) {
  const [, forceRefresh] = useReducer((c: number) => c + 1, 0);
  const [anchorPoint, setAnchorPoint] = useState<{ x: number; y: number } | null>(null);
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    origin: string;
  }>({ top: -9999, left: -9999, origin: 'top left' });
  const [customHex, setCustomHex] = useState<string>(DEFAULT_CUSTOM_HIGHLIGHT_HEX);
  const [customPickerOpen, setCustomPickerOpen] = useState(false);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const customTriggerRef = useRef<HTMLButtonElement | null>(null);
  const customPickerOpenRef = useRef(customPickerOpen);
  customPickerOpenRef.current = customPickerOpen;

  const isOpen = enabled && anchorPoint !== null;

  const closeMenu = useCallback(() => {
    setCustomPickerOpen(false);
    setAnchorPoint(null);
  }, []);

  useEffect(() => {
    if (!enabled) {
      closeMenu();
    }
  }, [closeMenu, enabled]);

  useEffect(() => {
    if (!editor || !isOpen) return;
    const refresh = () => forceRefresh();
    editor.on('selectionUpdate', refresh);
    editor.on('transaction', refresh);
    return () => {
      editor.off('selectionUpdate', refresh);
      editor.off('transaction', refresh);
    };
  }, [editor, isOpen]);

  // Listen for right-click inside ProseMirror when in Edit Mode
  useEffect(() => {
    if (!editor || !enabled || editor.isDestroyed) return;
    const dom = editor.view.dom;

    const handleContextMenu = (event: MouseEvent) => {
      if (event.shiftKey) return;
      const target = event.target as Element | null;
      if (target?.closest('button, input, textarea, [contenteditable="false"]')) {
        return;
      }

      event.preventDefault();

      // If no text is selected, move cursor to right-clicked position so block transforms apply there
      if (editor.state.selection.empty) {
        try {
          const hit = editor.view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (hit && typeof hit.pos === 'number') {
            const clamped = Math.max(0, Math.min(hit.pos, editor.state.doc.content.size));
            editor.commands.setTextSelection(clamped);
          }
        } catch {
          // Keep current selection if coordinate lookup fails (e.g. headless DOM)
        }
      }

      setCustomPickerOpen(false);
      setAnchorPoint({ x: event.clientX, y: event.clientY });
    };

    dom.addEventListener('contextmenu', handleContextMenu);
    return () => {
      dom.removeEventListener('contextmenu', handleContextMenu);
    };
  }, [editor, enabled]);

  // Smart edge-collision clamping around pointer coordinates
  useLayoutEffect(() => {
    if (!isOpen || !anchorPoint || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const vw = window.visualViewport?.width || window.innerWidth || 1024;
    const vh = window.visualViewport?.height || window.innerHeight || 768;
    const margin = 12;
    const w = rect.width || 256;
    const h = rect.height || 300;

    let left = anchorPoint.x;
    let originX: 'left' | 'right' = 'left';
    if (left + w > vw - margin) {
      left = Math.max(margin, anchorPoint.x - w);
      originX = 'right';
    }
    left = Math.max(margin, Math.min(left, vw - w - margin));

    let top = anchorPoint.y + 10;
    let originY: 'top' | 'bottom' = 'top';
    if (top + h > vh - margin) {
      top = Math.max(margin, anchorPoint.y - h - 10);
      originY = 'bottom';
    }
    top = Math.max(margin, Math.min(top, vh - h - margin));

    setCoords({ top, left, origin: `${originY} ${originX}` });
  }, [isOpen, anchorPoint]);

  // Dismiss on outside click, Escape, scroll, or resize
  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-vn-floating="true"]')) return;
      closeMenu();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (customPickerOpenRef.current) return;
        event.preventDefault();
        closeMenu();
        editor?.commands.focus();
      }
    };

    const handleViewportDismiss = () => {
      if (!customPickerOpenRef.current) {
        closeMenu();
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleViewportDismiss);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleViewportDismiss);
    };
  }, [closeMenu, editor, isOpen]);

  if (!isOpen || !editor || typeof document === 'undefined') return null;

  const isMac = isMacPlatform();
  const modKey = isMac ? 'Cmd+' : 'Ctrl+';

  const hasSelection = !editor.state.selection.empty;
  const isBold = editor.isActive('bold');
  const isItalic = editor.isActive('italic');
  const isUnderline = editor.isActive('underline');
  const isStrike = editor.isActive('strike');
  const isHighlight = editor.isActive('highlight');
  const activeHighlightAttr = editor.getAttributes('highlight')?.color;
  const activeHighlightColor: HighlightColor | null = isHighlight
    ? isHighlightColor(activeHighlightAttr)
      ? normalizeHighlightColor(activeHighlightAttr)
      : 'amber'
    : null;
  const isCustomActive = activeHighlightColor !== null && isCustomHighlightHex(activeHighlightColor);
  const displayedCustomHex =
    activeHighlightColor !== null && isCustomHighlightHex(activeHighlightColor)
      ? activeHighlightColor
      : customHex;
  const customCss = resolveHighlightCssColors(normalizeHighlightColor(displayedCustomHex));

  const isHeading1 = editor.isActive('heading', { level: 1 });
  const isHeading2 = editor.isActive('heading', { level: 2 });
  const isHeading3 = editor.isActive('heading', { level: 3 });
  const isBulletList = editor.isActive('bulletList');
  const isOrderedList = editor.isActive('orderedList');
  const isParagraph =
    !isHeading1 && !isHeading2 && !isHeading3 && !isBulletList && !isOrderedList;

  const hasAnyFormatting =
    hasSelection || isBold || isItalic || isUnderline || isStrike || isHighlight;

  const preventFocusLoss = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
  };

  const handleCut = async () => {
    if (!hasSelection) return;
    const text = getSelectedPlainText(editor);
    await copyTextSafe(text);
    editor.chain().focus().deleteSelection().run();
    closeMenu();
  };

  const handleCopy = async () => {
    if (!hasSelection) return;
    const text = getSelectedPlainText(editor);
    await copyTextSafe(text);
    closeMenu();
  };

  const handlePaste = async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        if (text) {
          editor.chain().focus().insertContent(text).run();
        }
      }
    } catch {
      // Clipboard read may require user permission; focus editor gracefully
      editor.commands.focus();
    }
    closeMenu();
  };

  const handleCustomColorChange = (nextHex: string) => {
    const normalized = normalizeHighlightColor(nextHex);
    setCustomHex(nextHex);
    editor.chain().setHighlight({ color: normalized }).run();
  };

  return createPortal(
    <>
      <div
        ref={menuRef}
        role="menu"
        aria-label="Formatting context menu"
        data-testid="editor-context-menu"
        className="kl-context-menu-enter fixed flex w-[284px] flex-col gap-1.5 rounded-[14px] p-2 select-none"
        style={{
          top: `${coords.top}px`,
          left: `${coords.left}px`,
          transformOrigin: coords.origin,
          zIndex: 'var(--z-popover)',
          backgroundColor: 'var(--bg-elevated)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-popover)',
          caretColor: 'transparent',
        }}
        onContextMenu={(event) => event.preventDefault()}
      >
        {/* Group 1: Word-style Quick Format Strip (Marks + Circular Highlights) */}
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-0.5 px-0.5">
            {(
              [
                {
                  key: 'bold',
                  label: `Bold (${modKey}B)`,
                  aria: 'Bold',
                  icon: 'bold' as const,
                  active: isBold,
                  run: () => editor.chain().focus().toggleBold().run(),
                },
                {
                  key: 'italic',
                  label: `Italic (${modKey}I)`,
                  aria: 'Italic',
                  icon: 'italic' as const,
                  active: isItalic,
                  run: () => editor.chain().focus().toggleItalic().run(),
                },
                {
                  key: 'underline',
                  label: `Underline (${modKey}U)`,
                  aria: 'Underline',
                  icon: 'underline' as const,
                  active: isUnderline,
                  run: () => editor.chain().focus().toggleUnderline().run(),
                },
                {
                  key: 'strike',
                  label: 'Strikethrough',
                  aria: 'Strikethrough',
                  icon: 'strikethrough' as const,
                  active: isStrike,
                  run: () => editor.chain().focus().toggleStrike().run(),
                },
              ] as const
            ).map((item) => (
              <Tooltip key={item.key} content={item.label} placement="top">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-label={item.aria}
                  aria-checked={item.active}
                  onMouseDown={preventFocusLoss}
                  onClick={item.run}
                  className="-my-1 inline-flex min-h-[44px] min-w-[44px] flex-1 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
                >
                  <span
                    className="inline-flex h-[32px] w-full items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                    style={
                      item.active
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            color: 'var(--accent-text)',
                          }
                        : { color: 'var(--text-primary)' }
                    }
                  >
                    <Icon name={item.icon} size={15} />
                  </span>
                </button>
              </Tooltip>
            ))}
          </div>

          <div className="flex items-center justify-between px-0.5">
            {HIGHLIGHT_COLORS.map((color) => {
              const isSelected = activeHighlightColor === color;
              const swatchCss = resolveHighlightCssColors(color);
              return (
                <Tooltip key={color} content={`${HIGHLIGHT_LABELS[color]} highlight`} placement="top">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-label={`${HIGHLIGHT_LABELS[color]} highlight`}
                    aria-checked={isSelected}
                    onMouseDown={preventFocusLoss}
                    onClick={() => {
                      setCustomPickerOpen(false);
                      editor.chain().focus().toggleHighlight({ color }).run();
                    }}
                    className="kl-swatch-trigger -my-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
                  >
                    <span
                      className="vn-hl-swatch kl-swatch-dot"
                      style={{
                        width: '20px',
                        height: '20px',
                        backgroundColor: swatchCss.swatchBg,
                        borderColor: swatchCss.swatchBorder,
                        boxShadow: isSelected
                          ? `0 0 0 2px var(--bg-elevated), 0 0 0 3.5px ${swatchCss.ring}`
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
                role="menuitem"
                aria-label="Custom highlight color"
                aria-haspopup="dialog"
                aria-expanded={customPickerOpen}
                onMouseDown={preventFocusLoss}
                onClick={() => setCustomPickerOpen((prev) => !prev)}
                className="kl-swatch-trigger -my-1.5 inline-flex size-[40px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 focus-visible:outline-none"
              >
                <span
                  className="vn-hl-swatch kl-swatch-dot kl-swatch-rainbow"
                  style={{
                    width: '20px',
                    height: '20px',
                    border: 0,
                    boxShadow: isCustomActive
                      ? `inset 0 0 0 1px rgba(15, 23, 42, 0.08), 0 0 0 2px var(--bg-elevated), 0 0 0 3.5px ${customCss.ring}`
                      : 'inset 0 0 0 1px rgba(15, 23, 42, 0.1)',
                  }}
                />
              </button>
            </Tooltip>
          </div>
        </div>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />

        {/* Group 2: Supported Block Styles */}
        <div className="grid grid-cols-6 gap-0 px-0.5" role="group" aria-label="Block style">
          {(
            [
              {
                key: 'paragraph',
                label: 'Body text',
                short: 'Text',
                active: isParagraph,
                run: () => {
                  editor.chain().focus().setParagraph().run();
                  closeMenu();
                },
              },
              {
                key: 'h1',
                label: 'Heading 1',
                short: 'H1',
                active: isHeading1,
                run: () => {
                  editor.chain().focus().toggleHeading({ level: 1 }).run();
                  closeMenu();
                },
              },
              {
                key: 'h2',
                label: 'Heading 2',
                short: 'H2',
                active: isHeading2,
                run: () => {
                  editor.chain().focus().toggleHeading({ level: 2 }).run();
                  closeMenu();
                },
              },
              {
                key: 'h3',
                label: 'Heading 3',
                short: 'H3',
                active: isHeading3,
                run: () => {
                  editor.chain().focus().toggleHeading({ level: 3 }).run();
                  closeMenu();
                },
              },
              {
                key: 'bullet',
                label: 'Bullet list',
                icon: 'list' as const,
                active: isBulletList,
                run: () => {
                  editor.chain().focus().toggleBulletList().run();
                  closeMenu();
                },
              },
              {
                key: 'ordered',
                label: 'Numbered list',
                icon: 'list-ordered' as const,
                active: isOrderedList,
                run: () => {
                  editor.chain().focus().toggleOrderedList().run();
                  closeMenu();
                },
              },
            ] as const
          ).map((block) => (
            <Tooltip key={block.key} content={block.label} placement="top">
              <button
                type="button"
                role="menuitemradio"
                aria-label={block.label}
                aria-checked={block.active}
                onMouseDown={preventFocusLoss}
                onClick={block.run}
                className="-my-1.5 inline-flex min-h-[44px] min-w-[44px] w-full cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
              >
                <span
                  className="inline-flex h-[30px] w-full items-center justify-center rounded-[7px] text-[11.5px] font-semibold transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                  style={
                    block.active
                      ? {
                          backgroundColor: 'var(--accent-soft)',
                          color: 'var(--accent-text)',
                        }
                      : { color: 'var(--text-secondary)' }
                  }
                >
                  {'icon' in block ? <Icon name={block.icon} size={14} /> : block.short}
                </span>
              </button>
            </Tooltip>
          ))}
        </div>

        <div className="h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />

        {/* Group 3: Essential Clipboard & Selection Actions */}
        <div className="flex flex-col">
          <button
            type="button"
            role="menuitem"
            disabled={!hasSelection}
            onMouseDown={preventFocusLoss}
            onClick={() => void handleCut()}
            className="-my-1 flex min-h-[44px] w-full cursor-pointer items-center rounded-[8px] bg-transparent p-0 text-left disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
          >
            <span className="flex h-[34px] w-full items-center justify-between gap-2 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]">
              <span className="flex items-center gap-2.5">
                <Icon name="scissors" size={14} />
                <span>Cut</span>
              </span>
              <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {modKey}X
              </span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            disabled={!hasSelection}
            onMouseDown={preventFocusLoss}
            onClick={() => void handleCopy()}
            className="-my-1 flex min-h-[44px] w-full cursor-pointer items-center rounded-[8px] bg-transparent p-0 text-left disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
          >
            <span className="flex h-[34px] w-full items-center justify-between gap-2 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]">
              <span className="flex items-center gap-2.5">
                <Icon name="copy" size={14} />
                <span>Copy</span>
              </span>
              <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {modKey}C
              </span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            onMouseDown={preventFocusLoss}
            onClick={() => void handlePaste()}
            className="-my-1 flex min-h-[44px] w-full cursor-pointer items-center rounded-[8px] bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
          >
            <span className="flex h-[34px] w-full items-center justify-between gap-2 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]">
              <span className="flex items-center gap-2.5">
                <Icon name="clipboard" size={14} />
                <span>Paste</span>
              </span>
              <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {modKey}V
              </span>
            </span>
          </button>

          <div className="my-1 h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />

          {isHighlight ? (
            <button
              type="button"
              role="menuitem"
              onMouseDown={preventFocusLoss}
              onClick={() => {
                editor.chain().focus().unsetHighlight().run();
                closeMenu();
              }}
              className="-my-1 flex min-h-[44px] w-full cursor-pointer items-center rounded-[8px] bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
            >
              <span className="flex h-[34px] w-full items-center gap-2.5 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]">
                <Icon name="highlighter" size={14} />
                <span>Remove highlight</span>
              </span>
            </button>
          ) : null}

          {hasAnyFormatting ? (
            <button
              type="button"
              role="menuitem"
              onMouseDown={preventFocusLoss}
              onClick={() => {
                editor.chain().focus().unsetAllMarks().run();
                closeMenu();
              }}
              className="-my-1 flex min-h-[44px] w-full cursor-pointer items-center rounded-[8px] bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
            >
              <span className="flex h-[34px] w-full items-center gap-2.5 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]">
                <Icon name="eraser" size={14} />
                <span>Clear formatting</span>
              </span>
            </button>
          ) : null}

          <button
            type="button"
            role="menuitem"
            onMouseDown={preventFocusLoss}
            onClick={() => {
              editor.chain().focus().selectAll().run();
              closeMenu();
            }}
            className="-my-1 flex min-h-[44px] w-full cursor-pointer items-center rounded-[8px] bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
          >
            <span className="flex h-[34px] w-full items-center justify-between gap-2 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]">
              <span className="flex items-center gap-2.5">
                <Icon name="file-text" size={14} />
                <span>Select all</span>
              </span>
              <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {modKey}A
              </span>
            </span>
          </button>
        </div>
      </div>

      <Popover
        open={isOpen && customPickerOpen}
        onClose={() => setCustomPickerOpen(false)}
        anchorRef={menuRef}
        arrowAnchorRef={customTriggerRef}
        ariaLabel="Context Color Picker"
        align="center"
        placement="bottom"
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
    </>,
    document.body,
  );
}
