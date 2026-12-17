import type { NoteLanguage } from './noteLanguage';

export type StudioScopeKind = 'lecture' | 'course';

export interface StudioScopeRef {
  scopeKind: StudioScopeKind;
  scopeId: string;
}

export interface ArtifactSourceRef {
  lectureId: string;
  lectureTitle?: string;
  blockId?: string | null;
  audioStartMs?: number | null;
}

export interface LinkedNoteBlockRef {
  lectureId: string;
  blockId: string;
  lineIndex: number;
}

// ---------------------------------------------------------------------------
// 1. Mindmap Studio Canonical Data Model (Step 3 ready)
// ---------------------------------------------------------------------------

export type MindmapLayout = 'radial' | 'logic-tree' | 'org-chart' | 'flowchart' | 'timeline';
export type MindmapStylePreset =
  | 'apple-minimal'
  | 'academic-structured'
  | 'color-branches'
  | 'monochrome-print';
export type BranchColorKey = 'blue' | 'teal' | 'amber' | 'purple' | 'rose' | 'sky' | 'neutral';
export type MindmapNodeKind = 'topic' | 'step' | 'decision' | 'milestone' | 'concept';

export interface MindmapNode {
  id: string;
  parentId: string | null;
  order: number;
  label: string;
  note?: string;
  branchColor?: BranchColorKey;
  nodeKind?: MindmapNodeKind;
  timeLabel?: string;
  /** Optional connector caption from the parent (e.g. "Yes" / "No" in Flowchart). */
  edgeLabel?: string;
  collapsed?: boolean;
  sourceRef?: ArtifactSourceRef;
  manualOffset?: { dx: number; dy: number };
}

export interface MindmapCrossLink {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  label?: string;
  style?: 'solid' | 'dashed';
}

export interface MindmapDocument {
  id: string;
  schemaVersion: 1;
  scopeKind: StudioScopeKind;
  scopeId: string;
  title: string;
  layout: MindmapLayout;
  stylePreset: MindmapStylePreset;
  rootId: string;
  nodes: Record<string, MindmapNode>;
  crossLinks: MindmapCrossLink[];
  createdAt: number;
  updatedAt: number;
  sourceSignature: string;
}

// ---------------------------------------------------------------------------
// 2. Action Hub Canonical Data Model (Step 2)
// ---------------------------------------------------------------------------

export type ActionItemStatus = 'open' | 'done' | 'needs_clarification';
export type ActionItemPriority = 'high' | 'medium' | 'low';
export type ActionItemCategory =
  | 'action'
  | 'decision_followup'
  | 'homework'
  | 'exam_prep'
  | 'reading'
  | 'clarify';
export type ActionItemOrigin = 'ai' | 'note_checkbox' | 'quick_mark' | 'manual';

export interface StudioActionItem {
  id: string;
  schemaVersion: 1;
  scopeKind: StudioScopeKind;
  scopeId: string;
  title: string;
  details?: string;
  blockerOrDependency?: string;
  decisionContext?: string;
  sourceQuote?: string;
  status: ActionItemStatus;
  assignee: string | null;
  isMine: boolean;
  dueDate: string | null;
  dueIsoDate?: string | null;
  priority: ActionItemPriority;
  category: ActionItemCategory;
  sourceRef?: ArtifactSourceRef;
  linkedNoteBlock?: LinkedNoteBlockRef;
  origin: ActionItemOrigin;
  createdAt: number;
  updatedAt: number;
}

export type ActionHubFilter = 'all' | 'open' | 'due_soon' | 'mine' | 'done';
export type ActionHubGroupBy = 'status' | 'priority' | 'owner' | 'lecture';

// ---------------------------------------------------------------------------
// 3. Practice & Recall Canonical Data Model (Step 4 ready)
// ---------------------------------------------------------------------------

export type QuizQuestionKind = 'mcq' | 'true_false' | 'short_answer';
export type QuizDifficulty = 'core' | 'standard' | 'challenge';

export interface QuizQuestion {
  id: string;
  kind: QuizQuestionKind;
  promptMd: string;
  options?: string[];
  correctIndex?: number;
  modelAnswerMd: string;
  explanationMd: string;
  topicHeading?: string;
  sourceRef?: ArtifactSourceRef;
}

export interface QuizAttemptAnswer {
  questionId: string;
  selectedIndex?: number | null;
  shortAnswerText?: string;
  outcome: 'correct' | 'partial' | 'incorrect';
  answeredAt: number;
}

export interface StudioQuizSet {
  id: string;
  schemaVersion: 1;
  scopeKind: StudioScopeKind;
  scopeId: string;
  title: string;
  difficulty: QuizDifficulty;
  language: NoteLanguage;
  questions: QuizQuestion[];
  lastAttempt?: {
    completedAt: number | null;
    answers: Record<string, QuizAttemptAnswer>;
    scoreCorrect: number;
    scoreTotal: number;
  };
  createdAt: number;
  updatedAt: number;
  sourceSignature: string;
}

export type FlashcardRating = 'again' | 'good' | 'easy';

export interface FlashcardSrsState {
  repetitions: number;
  intervalDays: number;
  easeFactor: number;
  dueAt: number;
  lapses: number;
  lastReviewedAt: number | null;
}

export interface StudioFlashcard {
  id: string;
  frontMd: string;
  backMd: string;
  topicHeading?: string;
  sourceRef?: ArtifactSourceRef;
  srs: FlashcardSrsState;
  origin: 'ai' | 'quiz_missed' | 'callout_seed' | 'manual';
  createdAt: number;
  updatedAt: number;
}

export interface StudioFlashcardDeck {
  id: string;
  schemaVersion: 1;
  scopeKind: StudioScopeKind;
  scopeId: string;
  title: string;
  language: NoteLanguage;
  cards: StudioFlashcard[];
  createdAt: number;
  updatedAt: number;
  sourceSignature: string;
}

// ---------------------------------------------------------------------------
// 4. Report Studio Canonical Data Model (Step 5 ready)
// ---------------------------------------------------------------------------

export type ReportTemplateId =
  | 'executive_summary'
  | 'study_guide'
  | 'meeting_minutes'
  | 'cornell_notes'
  | 'analytical_report';

export type ReportTone = 'neutral' | 'formal' | 'concise' | 'action_oriented';
export type ReportDepth = 'brief' | 'standard' | 'comprehensive';

export type ReportSectionKind =
  | 'executive_overview'
  | 'key_concepts'
  | 'discussion'
  | 'key_decisions'
  | 'action_items'
  | 'open_questions'
  | 'comparison_matrix'
  | 'cornell_table'
  | 'glossary'
  | 'timeline'
  | 'exam_traps'
  | 'recommendations'
  | 'custom';

export interface ReportSection {
  id: string;
  kind: ReportSectionKind;
  heading: string;
  bodyMd: string;
  enabled: boolean;
  lockedByUser: boolean;
  citations: ArtifactSourceRef[];
}

export interface ReportCustomization {
  tone: ReportTone;
  depth: ReportDepth;
  language: NoteLanguage;
  includeTimestamps: boolean;
  enabledSections: ReportSectionKind[];
  focusInstruction: string;
}

export interface StudioReportDocument {
  id: string;
  schemaVersion: 1;
  scopeKind: StudioScopeKind;
  scopeId: string;
  templateId: ReportTemplateId;
  title: string;
  subtitle?: string;
  customization: ReportCustomization;
  sections: ReportSection[];
  createdAt: number;
  updatedAt: number;
  sourceSignature: string;
}

// ---------------------------------------------------------------------------
// 5. Summary & Privacy Metadata
// ---------------------------------------------------------------------------

export interface StudioScopePrivacyInfo {
  excludedPrivateCount: number;
  publicBlockCount: number;
  privacyUnavailable: boolean;
  sourceSignature: string;
}

export interface StudioScopeSummary {
  mindmapCount: number;
  openActionCount: number;
  totalActionCount: number;
  clarifyActionCount: number;
  quizCount: number;
  dueFlashcardCount: number;
  reportCount: number;
  excludedPrivateCount: number;
  publicBlockCount: number;
  privacyUnavailable: boolean;
}
