import type { Editor } from '@tiptap/core';
import { createContext, useContext, useEffect, useState } from 'react';
import type { AppTheme } from '../../bridge-client/types';

export const EditorThemeContext = createContext<AppTheme | null>(null);

export function useEditorTheme(editor: Editor, getTheme: () => AppTheme): AppTheme {
  const ctxTheme = useContext(EditorThemeContext);
  const [txTheme, setTxTheme] = useState<AppTheme>(() => getTheme());

  useEffect(() => {
    if (ctxTheme !== null) return;
    setTxTheme(getTheme());
    const sync = () => {
      setTxTheme(getTheme());
    };
    editor.on('transaction', sync);
    editor.on('update', sync);
    return () => {
      editor.off('transaction', sync);
      editor.off('update', sync);
    };
  }, [editor, getTheme, ctxTheme]);

  return ctxTheme ?? txTheme;
}
