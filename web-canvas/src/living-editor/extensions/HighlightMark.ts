import { Mark, mergeAttributes } from '@tiptap/core';
import {
  isCustomHighlightHex,
  isHighlightColor,
  isPresetHighlightColor,
  normalizeHighlightColor,
  PRESET_HIGHLIGHT_COLORS,
  resolveHighlightCssColors,
  type CustomHighlightHex,
  type HighlightColor,
  type PresetHighlightColor,
} from '../../shared/colorUtils';

export {
  isCustomHighlightHex,
  isHighlightColor,
  isPresetHighlightColor,
  normalizeHighlightColor,
  resolveHighlightCssColors,
  type CustomHighlightHex,
  type HighlightColor,
  type PresetHighlightColor,
};

export const HIGHLIGHT_COLORS: readonly PresetHighlightColor[] = PRESET_HIGHLIGHT_COLORS;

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
    const customStyle = isCustomHighlightHex(color)
      ? (() => {
          const css = resolveHighlightCssColors(color);
          return `background-color: ${css.bg};`;
        })()
      : undefined;
    return [
      'mark',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        class: 'vn-hl',
        'data-hl-color': color,
        ...(customStyle ? { style: customStyle } : {}),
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
