import type { Editor } from '@tiptap/core';
import { useEffect, useState } from 'react';
import type { AppTheme } from '../../bridge-client/types';

export function useEditorTheme(editor: Editor, getTheme: () => AppTheme): AppTheme {
  const [theme, setTheme] = useState<AppTheme>(() => getTheme());

  useEffect(() => {
    setTheme(getTheme());
    const sync = () => {
      setTheme(getTheme());
    };
    editor.on('transaction', sync);
    editor.on('update', sync);
    return () => {
      editor.off('transaction', sync);
      editor.off('update', sync);
    };
  }, [editor, getTheme]);

  return theme;
}
