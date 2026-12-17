import type { Ref } from 'react';
import { EditFormattingBar, type LivingEditorInstance } from '../living-editor';

export interface MobileEditDockProps {
  editor: LivingEditorInstance | null;
  onFinishEditing: () => void;
  canDocumentUndo?: boolean;
  canDocumentRedo?: boolean;
  onDocumentUndo?: () => void;
  onDocumentRedo?: () => void;
  shellRef?: Ref<HTMLDivElement>;
  lifted?: boolean;
}

export function MobileEditDock({
  editor,
  onFinishEditing,
  canDocumentUndo = false,
  canDocumentRedo = false,
  onDocumentUndo,
  onDocumentRedo,
  shellRef,
  lifted = false,
}: MobileEditDockProps) {
  if (!editor) return null;

  return (
    <div
      ref={shellRef}
      data-lifted={lifted ? 'true' : 'false'}
      className="kl-mobile-edit-shell"
    >
      <div
        data-testid="mobile-edit-dock"
        className="kl-mobile-edit-pill kl-glass-surface"
      >
        <EditFormattingBar
          editor={editor}
          orientation="floating"
          popoverPlacement="top"
          onFinishEditing={onFinishEditing}
          canDocumentUndo={canDocumentUndo}
          canDocumentRedo={canDocumentRedo}
          onDocumentUndo={onDocumentUndo}
          onDocumentRedo={onDocumentRedo}
        />
      </div>
    </div>
  );
}
