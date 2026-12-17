export type DocumentHistorySource =
  | 'manual_edit'
  | 'manual_delete'
  | 'manual_create'
  | 'ai_edit'
  | 'ai_delete'
  | 'style_switch'
  | 'polish';

export interface LectureHistoryState {
  lectureId: string;
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  lastUndoLabel: string | null;
  lastRedoLabel: string | null;
}

export interface HistoryStepResult {
  ok: boolean;
  label?: string;
  source?: DocumentHistorySource;
  restoredBlockCount?: number;
}

export interface DocumentHistoryBridge {
  getState(lectureId: string): LectureHistoryState;
  subscribe(listener: () => void): () => void;
  undo(lectureId: string): Promise<HistoryStepResult>;
  redo(lectureId: string): Promise<HistoryStepResult>;
}

export function createEmptyLectureHistoryState(lectureId: string): LectureHistoryState {
  return {
    lectureId,
    canUndo: false,
    canRedo: false,
    undoCount: 0,
    redoCount: 0,
    lastUndoLabel: null,
    lastRedoLabel: null,
  };
}
