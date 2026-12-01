import type { Editor } from '@tiptap/core';
import { useEffect, useState } from 'react';

export function useEditorEditable(editor: Editor): boolean {
  const [editable, setEditable] = useState<boolean>(() => editor.isEditable);

  useEffect(() => {
    setEditable(editor.isEditable);
    const sync = () => {
      setEditable(editor.isEditable);
    };
    editor.on('transaction', sync);
    editor.on('update', sync);
    return () => {
      editor.off('transaction', sync);
      editor.off('update', sync);
    };
  }, [editor]);

  return editable;
}
