import type { Editor } from '@tiptap/core';
import { createContext, useContext, useEffect, useState } from 'react';

export const EditorEditableContext = createContext<boolean | null>(null);

export function useEditorEditable(editor: Editor): boolean {
  const ctxEditable = useContext(EditorEditableContext);
  const [txEditable, setTxEditable] = useState<boolean>(() => editor.isEditable);

  useEffect(() => {
    if (ctxEditable !== null) return;
    setTxEditable(editor.isEditable);
    const sync = () => {
      setTxEditable(editor.isEditable);
    };
    editor.on('transaction', sync);
    editor.on('update', sync);
    return () => {
      editor.off('transaction', sync);
      editor.off('update', sync);
    };
  }, [editor, ctxEditable]);

  return ctxEditable ?? txEditable;
}
