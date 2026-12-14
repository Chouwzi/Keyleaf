import { Mark, Node } from '@tiptap/core';

export const FONT_SIZES = ['sm', 'lg', 'xl', 'xxl'] as const;
export const FONT_COLORS = ['red', 'orange', 'green', 'blue', 'purple', 'gray'] as const;

export const FONT_SIZE_CSS: Record<string, string> = {
  sm: '0.85em',
  lg: '1.2em',
  xl: '1.45em',
  xxl: '1.8em',
};
/** Custom point sizes are stored as e.g. "18pt" or "10.5pt". */
export const POINT_SIZE_RE = /^\d{1,3}(?:\.\d)?pt$/;
export const MIN_POINT_SIZE = 1;
export const MAX_POINT_SIZE = 400;

/** Parses user input such as "18", "18pt" or "10,5" into a stored size value, or null if invalid. */
export function normalizePointSize(raw: string): string | null {
  const match = raw.trim().toLowerCase().replace(',', '.').match(/^(\d{1,3}(?:\.\d)?)\s*(?:pt)?$/);
  if (!match) return null;
  const n = Number(match[1]);
  if (!(n >= MIN_POINT_SIZE && n <= MAX_POINT_SIZE)) return null;
  return `${n}pt`;
}

export function fontSizeToCss(value: string): string | undefined {
  if (FONT_SIZE_CSS[value]) return FONT_SIZE_CSS[value];
  return POINT_SIZE_RE.test(value) ? value : undefined;
}

export const FONT_COLOR_CSS: Record<string, string> = {
  red: '#d64545',
  orange: '#d9730d',
  green: '#2e8b57',
  blue: '#2f6fdb',
  purple: '#8a4fd0',
  gray: '#808080',
};

function createStyleMark(
  name: 'fontSize' | 'textColor',
  dataAttr: string,
  cssProp: string,
  resolve: (value: string) => string | undefined,
) {
  return Mark.create({
    name,
    addAttributes() {
      return {
        value: {
          default: null,
          parseHTML: (el) => el.getAttribute(dataAttr),
          renderHTML: (attrs) => {
            const css = resolve(String(attrs.value));
            return css ? { [dataAttr]: String(attrs.value), style: `${cssProp}: ${css}` } : {};
          },
        },
      };
    },
    parseHTML() {
      return [{ tag: `span[${dataAttr}]` }];
    },
    renderHTML({ HTMLAttributes }) {
      return ['span', HTMLAttributes, 0];
    },
  });
}

export const FontSizeMark = createStyleMark('fontSize', 'data-fs', 'font-size', fontSizeToCss);
export const TextColorMark = createStyleMark('textColor', 'data-fc', 'color', (value) => FONT_COLOR_CSS[value]);

/** Drawing data format: "color:M1 2 L3 4;color:M5 6 L7 8" in a 320x160 viewBox. */
export function parseStrokes(data: string): { color: string; d: string }[] {
  return data
    .split(';')
    .map((part) => {
      const [color = '', d = ''] = part.split(':');
      return { color, d };
    })
    .filter((stroke) => /^[ML0-9 ]+$/.test(stroke.d));
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export const InlineDrawingNode = Node.create({
  name: 'inlineDrawing',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      data: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-vn-draw') ?? '',
        renderHTML: (attrs) => ({ 'data-vn-draw': String(attrs.data) }),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'svg[data-vn-draw]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      `${SVG_NS} svg`,
      { ...HTMLAttributes, class: 'vn-drawing', viewBox: '0 0 320 160', role: 'img', 'aria-label': 'Drawing' },
      ...parseStrokes(String(node.attrs.data)).map((stroke) => [
        `${SVG_NS} path`,
        { d: stroke.d, stroke: FONT_COLOR_CSS[stroke.color] ?? 'currentColor' },
      ]),
    ];
  },
});
