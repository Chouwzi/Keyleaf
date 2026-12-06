import { Mark, mergeAttributes } from '@tiptap/core';

export type HighlightColor = 'amber' | 'blue' | 'green' | 'rose' | 'purple';

export const HIGHLIGHT_COLORS: readonly HighlightColor[] = [
  'amber',
  'blue',
  'green',
  'rose',
  'purple',
] as const;

const HIGHLIGHT_COLOR_SET: ReadonlySet<string> = new Set(HIGHLIGHT_COLORS);

export function isHighlightColor(value: unknown): value is HighlightColor {
  return typeof value === 'string' && HIGHLIGHT_COLOR_SET.has(value);
}

export function normalizeHighlightColor(value: unknown): HighlightColor {
  return isHighlightColor(value) ? value : 'amber';
}

export interface HighlightMarkOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    highlight: {
      setHighlight: (attributes?: { color?: HighlightColor }) => ReturnType;
      toggleHighlight: (attributes?: { color?: HighlightColor }) => ReturnType;
      unsetHighlight: () => ReturnType;
    };
  }
}

export const HighlightMark = Mark.create<HighlightMarkOptions>({
  name: 'highlight',

  addOptions() {
    return {
      HTMLAttributes: {},
    };
  },

  addAttributes() {
    return {
      color: {
        default: 'amber' satisfies HighlightColor,
        parseHTML: (element) => normalizeHighlightColor(element.getAttribute('data-hl-color')),
        renderHTML: (attributes) => ({
          'data-hl-color': normalizeHighlightColor(attributes.color),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'mark[data-hl-color]' }, { tag: 'mark' }];
  },

  renderHTML({ HTMLAttributes }) {
    const color = normalizeHighlightColor(HTMLAttributes['data-hl-color']);
    return [
      'mark',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        class: 'vn-hl',
        'data-hl-color': color,
      }),
      0,
    ];
  },

  addCommands() {
    return {
      setHighlight:
        (attributes) =>
        ({ commands }) =>
          commands.setMark(this.name, {
            color: normalizeHighlightColor(attributes?.color),
          }),
      toggleHighlight:
        (attributes) =>
        ({ commands }) =>
          commands.toggleMark(this.name, {
            color: normalizeHighlightColor(attributes?.color),
          }),
      unsetHighlight:
        () =>
        ({ commands }) =>
          commands.unsetMark(this.name),
    };
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-h': () => this.editor.commands.toggleHighlight({ color: 'amber' }),
    };
  },
});
