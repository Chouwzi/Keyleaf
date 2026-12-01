import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

const telexGuardKey = new PluginKey('telexGuard');

export const TelexGuardExtension = Extension.create({
  name: 'telexGuard',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: telexGuardKey,
        props: {
          attributes: {
            spellcheck: 'false',
            autocorrect: 'off',
            autocapitalize: 'sentences',
          },
          handleTextInput(view) {
            // Never intercept or transform text while Vietnamese Telex or S Pen composition is active
            if (view.composing) {
              return false;
            }
            return false;
          },
        },
      }),
    ];
  },
});
