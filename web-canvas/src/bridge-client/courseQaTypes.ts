export const LIBRARY_QA_SCOPE_ID = '__library__';

export interface CourseQaCitation {
  key: string;
  lectureId: string;
  lectureTitle: string;
  courseTitle?: string;
  /** Human-readable chip label, e.g. "Session 2 · 04:14" or "Algorithms · Session 2 · 04:14". */
  label: string;
  blockId?: string | null;
  audioStartMs?: number | null;
}

export interface CourseQaTurn {
  id: string;
  courseId: string;
  role: 'user' | 'assistant';
  contentMd: string;
  createdAt: number;
  citations?: readonly CourseQaCitation[];
  lecturesUsed?: number;
}

export interface CourseQaStreamState {
  courseId: string;
  phase: 'thinking' | 'content';
  text: string;
}

export interface CourseQaResult {
  turns: readonly CourseQaTurn[];
  emptyNotes?: boolean;
}

export interface CourseQaBridge {
  getCourseQaTurns(courseId: string): readonly CourseQaTurn[];
  askCourseQuestion(courseId: string, question: string): Promise<CourseQaResult>;
  clearCourseQa(courseId: string): void;
  subscribeCourseQaStream?(listener: (state: CourseQaStreamState | null) => void): () => void;
}
