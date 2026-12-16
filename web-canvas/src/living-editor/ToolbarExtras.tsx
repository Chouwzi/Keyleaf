import type { Editor } from '@tiptap/core';
import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { useI18n, type TranslationKey } from '../i18n';
import { toSafeHttpHref } from '../shared/markdownText';
import { CustomButton, Icon, Popover, Tooltip } from '../ui-primitives';
import {
  FONT_COLORS,
  FONT_COLOR_CSS,
  FONT_SIZES,
  MAX_DRAWING_DATA_LENGTH,
  MAX_DRAWING_STROKES,
  fontColorToCss,
  normalizePointSize,
  parseStrokes,
} from './extensions/richTextExtras';

const keepFocus = (event: MouseEvent) => event.preventDefault();

const SIZE_LABEL_KEYS: Readonly<Record<(typeof FONT_SIZES)[number], TranslationKey>> = {
  sm: 'toolbar.size.sm',
  lg: 'toolbar.size.lg',
  xl: 'toolbar.size.xl',
  xxl: 'toolbar.size.xxl',
};

const COLOR_LABEL_KEYS: Readonly<Record<(typeof FONT_COLORS)[number], TranslationKey>> = {
  red: 'toolbar.color.red',
  orange: 'toolbar.color.orange',
  green: 'toolbar.color.green',
  blue: 'toolbar.color.blue',
  purple: 'toolbar.color.purple',
  gray: 'toolbar.color.gray',
};

interface ToolProps {
  name: string;
  tip: string;
  onClick: () => void;
  children: ReactNode;
  active?: boolean;
  disabled?: boolean;
  tooltipPlacement?: 'top' | 'bottom' | 'left' | 'right';
}

function Tool({
  name,
  tip,
  onClick,
  children,
  active,
  disabled,
  tooltipPlacement = 'bottom',
}: ToolProps) {
  return (
    <Tooltip content={`${name} - ${tip}`} placement={tooltipPlacement}>
      <CustomButton
        variant="icon"
        aria-label={name}
        aria-pressed={active}
        data-active={active ? 'true' : undefined}
        className="vn-edit-toolbar-btn"
        disabled={disabled}
        onMouseDown={keepFocus}
        onClick={onClick}
      >
        {children}
      </CustomButton>
    </Tooltip>
  );
}

function Glyph({ d }: { d: string }) {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function serializedStrokesLength(items: readonly string[]): number {
  if (items.length === 0) return 0;
  let total = items.length - 1;
  for (const item of items) total += item.length;
  return total;
}

function DrawingPad({ onInsert }: { onInsert: (data: string) => void }) {
  const { t } = useI18n();
  const [strokes, setStrokes] = useState<string[]>([]);
  const [color, setColor] = useState<string>('blue');
  const drawing = useRef(false);
  const strokesRef = useRef<string[]>([]);
  strokesRef.current = strokes;

  const point = (event: PointerEvent<SVGSVGElement>): string | null => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return null;
    const x = Math.round(((event.clientX - box.left) / box.width) * 320);
    const y = Math.round(((event.clientY - box.top) / box.height) * 160);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return `${Math.min(320, Math.max(0, x))} ${Math.min(160, Math.max(0, y))}`;
  };
  const stop = () => {
    drawing.current = false;
  };

  return (
    <div className="flex flex-col gap-2">
      <svg
        className="vn-drawing-pad"
        viewBox="0 0 320 160"
        aria-label={t('toolbar.drawingArea')}
        onPointerDown={(event) => {
          const p = point(event);
          if (!p) return;
          const nextStroke = `${color}:M${p} L${p}`;
          const current = strokesRef.current;
          const nextLen =
            serializedStrokesLength(current) + (current.length > 0 ? 1 : 0) + nextStroke.length;
          if (current.length >= MAX_DRAWING_STROKES || nextLen > MAX_DRAWING_DATA_LENGTH) {
            return;
          }
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // Pointer capture can throw for synthetic or already-released pointers.
          }
          drawing.current = true;
          setStrokes((prev) => {
            if (prev.length >= MAX_DRAWING_STROKES) return prev;
            const totalLen =
              serializedStrokesLength(prev) + (prev.length > 0 ? 1 : 0) + nextStroke.length;
            if (totalLen > MAX_DRAWING_DATA_LENGTH) return prev;
            return [...prev, nextStroke];
          });
        }}
        onPointerMove={(event) => {
          if (!drawing.current) return;
          const p = point(event);
          if (!p) return;
          const segment = ` L${p}`;
          setStrokes((prev) => {
            if (prev.length === 0) return prev;
            if (serializedStrokesLength(prev) + segment.length > MAX_DRAWING_DATA_LENGTH) {
              drawing.current = false;
              return prev;
            }
            return [...prev.slice(0, -1), `${prev[prev.length - 1]}${segment}`];
          });
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
        onLostPointerCapture={stop}
      >
        {parseStrokes(strokes.join(';')).map((stroke, index) => (
          <path key={index} d={stroke.d} stroke={fontColorToCss(stroke.color) ?? 'currentColor'} />
        ))}
      </svg>
      <div className="flex items-center gap-1">
        {FONT_COLORS.map((c) => (
          <button key={c} type="button" aria-label={t('toolbar.colorPencil', { color: t(COLOR_LABEL_KEYS[c]) })} aria-pressed={color === c}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
            onClick={() => setColor(c)}>
            <span className="vn-color-dot" style={{ backgroundColor: FONT_COLOR_CSS[c] }} />
          </button>
        ))}
      </div>
      <div className="flex justify-end gap-2">
        <CustomButton variant="ghost" size="sm" disabled={!strokes.length}
          onClick={() => setStrokes((prev) => prev.slice(0, -1))}>
          {t('toolbar.undoStroke')}
        </CustomButton>
        <CustomButton variant="ghost" size="sm" disabled={!strokes.length} onClick={() => setStrokes([])}>
          {t('toolbar.clearDrawing')}
        </CustomButton>
        <CustomButton variant="ghost" size="sm" disabled={!strokes.length}
          onClick={() => onInsert(strokes.join(';'))}>
          {t('toolbar.insertDrawing')}
        </CustomButton>
      </div>
    </div>
  );
}

type Panel = 'size' | 'color' | 'draw' | 'link';

export interface ToolbarExtrasProps {
  editor: Editor;
  popoverPlacement?: 'bottom' | 'top' | 'left' | 'right';
  popoverOffsetPx?: number;
  tooltipPlacement?: 'top' | 'bottom' | 'left' | 'right';
  onPopoverOpenChange?: (open: boolean) => void;
}

export function ToolbarExtras({
  editor,
  popoverPlacement = 'bottom',
  popoverOffsetPx,
  tooltipPlacement = 'bottom',
  onPopoverOpenChange,
}: ToolbarExtrasProps) {
  const { t } = useI18n();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [sizeInput, setSizeInput] = useState('');
  const [url, setUrl] = useState('');
  const sizeRef = useRef<HTMLSpanElement>(null);
  const colorRef = useRef<HTMLSpanElement>(null);
  const drawRef = useRef<HTMLSpanElement>(null);
  const linkRef = useRef<HTMLSpanElement>(null);
  const sizeInputRef = useRef<HTMLInputElement>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    onPopoverOpenChange?.(panel !== null);
  }, [onPopoverOpenChange, panel]);

  useEffect(() => {
    return () => {
      onPopoverOpenChange?.(false);
    };
  }, [onPopoverOpenChange]);

  useEffect(() => {
    if (panel === 'size') sizeInputRef.current?.focus();
    else if (panel === 'link') linkInputRef.current?.focus();
  }, [panel]);

  const close = () => setPanel(null);
  const toggle = (next: Panel) => setPanel((prev) => (prev === next ? null : next));
  const size = editor.getAttributes('fontSize').value as string | undefined;
  const color = editor.getAttributes('textColor').value as string | undefined;

  const setStyle = (mark: 'fontSize' | 'textColor', value: string | null) => {
    const chain = editor.chain().focus();
    if (value) chain.setMark(mark, { value }).run();
    else chain.unsetMark(mark).run();
    close();
  };

  const applySize = () => {
    const value = normalizePointSize(sizeInput);
    if (value) setStyle('fontSize', value);
  };

  const applyLink = () => {
    const trimmed = url.trim();
    if (!trimmed) return;
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
    const href = toSafeHttpHref(hasScheme ? trimmed : `https://${trimmed}`);
    if (!href) return;
    const chain = editor.chain().focus();
    if (editor.state.selection.empty && !editor.isActive('link')) {
      chain.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run();
    } else {
      chain.extendMarkRange('link').setLink({ href }).run();
    }
    close();
  };

  const showPopoverArrow = popoverPlacement === 'bottom' || popoverPlacement === 'top';

  return (
    <>
      <span className="vn-edit-toolbar-sep" aria-hidden="true" />
      <span ref={sizeRef}>
        <Tool name={t('toolbar.fontSize')} tip={t('toolbar.fontSize.tip')} tooltipPlacement={tooltipPlacement} onClick={() => {
          setSizeInput(size?.endsWith('pt') ? size.slice(0, -2) : '');
          toggle('size');
        }}>
          <span className="text-sm font-semibold">Aa</span>
        </Tool>
      </span>
      <span ref={colorRef}>
        <Tool name={t('toolbar.fontColor')} tip={t('toolbar.fontColor.tip')} tooltipPlacement={tooltipPlacement} onClick={() => toggle('color')}>
          <span className="text-sm font-semibold"
            style={{ borderBottom: `3px solid ${fontColorToCss(color) ?? 'currentColor'}` }}>
            A
          </span>
        </Tool>
      </span>
      <span ref={drawRef}>
        <Tool name={t('toolbar.pencil')} tip={t('toolbar.pencil.tip')} tooltipPlacement={tooltipPlacement} onClick={() => toggle('draw')}>
          <Icon name="pencil" size={16} />
        </Tool>
      </span>
      <span className="vn-edit-toolbar-sep" aria-hidden="true" />
      <span ref={linkRef}>
        <Tool name={t('toolbar.link')} tip={t('toolbar.link.tip')} tooltipPlacement={tooltipPlacement} active={editor.isActive('link')}
          onClick={() => {
            setUrl(String(editor.getAttributes('link').href ?? ''));
            toggle('link');
          }}>
          <Glyph d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1" />
        </Tool>
      </span>
      <Tool name={t('toolbar.undo')} tip={t('toolbar.undo.tip')} tooltipPlacement={tooltipPlacement} disabled={!editor.can().undo()}
        onClick={() => editor.chain().focus().undo().run()}>
        <Glyph d="M9 7L4 12l5 5M4 12h10a6 6 0 0 1 6 6" />
      </Tool>
      <Tool name={t('toolbar.redo')} tip={t('toolbar.redo.tip')} tooltipPlacement={tooltipPlacement} disabled={!editor.can().redo()}
        onClick={() => editor.chain().focus().redo().run()}>
        <Glyph d="M15 7l5 5-5 5M20 12H10a6 6 0 0 0-6 6" />
      </Tool>

      <Popover open={panel === 'size'} onClose={close} anchorRef={sizeRef} placement={popoverPlacement} offsetPx={popoverOffsetPx} showArrow={showPopoverArrow} ariaLabel={t('toolbar.fontSizes')}>
        <div className="flex flex-col items-start gap-1">
          <div className="flex items-center gap-2">
            <input
              ref={sizeInputRef}
              className="vn-link-input min-h-[44px] text-[16px] lg:text-[13.5px]"
              style={{ width: '78px' }}
              type="text"
              inputMode="decimal"
              aria-label={t('toolbar.fontSizeInput')}
              placeholder="18 pt"
              value={sizeInput}
              onChange={(event) => setSizeInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') applySize();
              }}
            />
            <CustomButton variant="ghost" size="sm" disabled={!normalizePointSize(sizeInput)}
              onMouseDown={keepFocus} onClick={applySize}>
              {t('toolbar.fontSizeApply')}
            </CustomButton>
          </div>
          {[null, ...FONT_SIZES].map((value) => (
            <CustomButton key={value ?? 'normal'} variant="ghost" size="sm" aria-pressed={(size ?? null) === value}
              onMouseDown={keepFocus} onClick={() => setStyle('fontSize', value)}>
              {value ? t(SIZE_LABEL_KEYS[value]) : t('toolbar.size.normal')}
            </CustomButton>
          ))}
        </div>
      </Popover>
      <Popover open={panel === 'color'} onClose={close} anchorRef={colorRef} placement={popoverPlacement} offsetPx={popoverOffsetPx} showArrow={showPopoverArrow} ariaLabel={t('toolbar.fontColors')}>
        <div className="flex items-center gap-2">
          {FONT_COLORS.map((c) => (
            <button key={c} type="button" aria-label={t('toolbar.colorText', { color: t(COLOR_LABEL_KEYS[c]) })} aria-pressed={color === c}
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              onMouseDown={keepFocus} onClick={() => setStyle('textColor', c)}>
              <span className="vn-color-dot" style={{ backgroundColor: FONT_COLOR_CSS[c] }} />
            </button>
          ))}
          <CustomButton variant="ghost" size="sm" onMouseDown={keepFocus} onClick={() => setStyle('textColor', null)}>
            {t('toolbar.color.default')}
          </CustomButton>
        </div>
      </Popover>
      <Popover open={panel === 'draw'} onClose={close} anchorRef={drawRef} placement={popoverPlacement} offsetPx={popoverOffsetPx} showArrow={showPopoverArrow} ariaLabel={t('toolbar.drawingPad')}>
        <DrawingPad
          onInsert={(data) => {
            // Insert after the selection so selected text is not replaced.
            editor.chain().focus().insertContentAt(editor.state.selection.to, { type: 'inlineDrawing', attrs: { data } }).run();
            close();
          }}
        />
      </Popover>
      <Popover open={panel === 'link'} onClose={close} anchorRef={linkRef} placement={popoverPlacement} offsetPx={popoverOffsetPx} showArrow={showPopoverArrow} ariaLabel={t('toolbar.editLink')}>
        <div className="flex items-center gap-2">
          <input ref={linkInputRef} className="vn-link-input min-h-[44px] text-[16px] lg:text-[13.5px]" aria-label={t('toolbar.linkAddress')} placeholder="https://" value={url}
            onChange={(event) => setUrl(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && applyLink()} />
          <CustomButton variant="ghost" size="sm" onClick={applyLink}>{t('toolbar.linkApply')}</CustomButton>
          {editor.isActive('link') ? (
            <CustomButton variant="ghost" size="sm"
              onClick={() => {
                editor.chain().focus().extendMarkRange('link').unsetLink().run();
                close();
              }}>
              {t('toolbar.linkRemove')}
            </CustomButton>
          ) : null}
        </div>
      </Popover>
    </>
  );
}
