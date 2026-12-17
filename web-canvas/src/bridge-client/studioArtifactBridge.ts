import type { NoteLanguage } from '../shared/noteLanguage';
import type {
  MindmapDocument,
  MindmapLayout,
  MindmapStylePreset,
  QuizDifficulty,
  ReportCustomization,
  ReportTemplateId,
  StudioActionItem,
  StudioFlashcardDeck,
  StudioQuizSet,
  StudioReportDocument,
  StudioScopeKind,
  StudioScopePrivacyInfo,
  StudioScopeRef,
  StudioScopeSummary,
} from '../shared/studioArtifactTypes';
import type { NoteBlock } from './types';

export interface StudioScopeNoteEntry {
  lectureId: string;
  lectureTitle: string;
  durationMs: number;
  audioPath: string;
  publicBlocks: NoteBlock[];
}

export interface StudioActionExtractOptions {
  userName?: string | null;
  language?: NoteLanguage;
  useAi?: boolean;
  maskSensitive?: boolean;
  existingItems?: readonly StudioActionItem[];
}

export interface StudioActionExtractResult {
  items: StudioActionItem[];
  detectedParticipants: string[];
  privacy: StudioScopePrivacyInfo;
  usedAi: boolean;
  fallbackReason?: string;
}

export interface StudioArtifactsBridge {
  getScopeSummary(scope: StudioScopeRef): Promise<StudioScopeSummary>;
  getScopePrivacyInfo(scope: StudioScopeRef): StudioScopePrivacyInfo;
  getScopeNoteBlocks(scope: StudioScopeRef): readonly StudioScopeNoteEntry[];
  listActionItems(scope: StudioScopeRef): Promise<StudioActionItem[]>;
  saveActionItem(item: StudioActionItem): Promise<StudioActionItem>;
  saveActionItems(
    scope: StudioScopeRef,
    items: readonly StudioActionItem[],
  ): Promise<StudioActionItem[]>;
  deleteActionItem(id: string, scope?: StudioScopeRef): Promise<void>;
  extractActionItems(
    scope: StudioScopeRef,
    options?: StudioActionExtractOptions,
  ): Promise<StudioActionExtractResult>;
  deleteScopeArtifacts(scopeKind: StudioScopeKind, scopeId: string): Promise<void>;
  // Mindmap Studio (Step 3)
  listMindmaps(scope: StudioScopeRef): Promise<MindmapDocument[]>;
  saveMindmap(doc: MindmapDocument): Promise<MindmapDocument>;
  deleteMindmap(id: string, scope?: StudioScopeRef): Promise<void>;
  generateMindmap(
    scope: StudioScopeRef,
    options?: StudioMindmapGenerateOptions,
  ): Promise<StudioMindmapGenerateResult>;
  transformMindmapBranch(
    scope: StudioScopeRef,
    doc: MindmapDocument,
    nodeId: string,
    action: MindmapBranchAction,
    options?: StudioMindmapGenerateOptions,
  ): Promise<StudioMindmapBranchResult>;
  // Practice & Recall Studio (Step 4)
  listQuizzes(scope: StudioScopeRef): Promise<StudioQuizSet[]>;
  saveQuiz(quiz: StudioQuizSet): Promise<StudioQuizSet>;
  deleteQuiz(id: string, scope?: StudioScopeRef): Promise<void>;
  generateQuiz(
    scope: StudioScopeRef,
    options?: StudioQuizGenerateOptions,
  ): Promise<StudioQuizGenerateResult>;
  listFlashcardDecks(scope: StudioScopeRef): Promise<StudioFlashcardDeck[]>;
  saveFlashcardDeck(deck: StudioFlashcardDeck): Promise<StudioFlashcardDeck>;
  deleteFlashcardDeck(id: string, scope?: StudioScopeRef): Promise<void>;
  generateFlashcards(
    scope: StudioScopeRef,
    options?: StudioFlashcardGenerateOptions,
  ): Promise<StudioFlashcardGenerateResult>;
  // Report Studio (Step 5)
  listReports(scope: StudioScopeRef): Promise<StudioReportDocument[]>;
  saveReport(doc: StudioReportDocument): Promise<StudioReportDocument>;
  deleteReport(id: string, scope?: StudioScopeRef): Promise<void>;
  generateReport(
    scope: StudioScopeRef,
    options: StudioReportGenerateOptions,
  ): Promise<StudioReportGenerateResult>;
  regenerateReportSection(
    scope: StudioScopeRef,
    doc: StudioReportDocument,
    sectionId: string,
    options?: StudioReportSectionRegenOptions,
  ): Promise<StudioReportSectionRegenResult>;
}

export type MindmapBranchAction = 'expand' | 'simplify' | 'flowchart';

export interface StudioMindmapGenerateOptions {
  language?: NoteLanguage;
  /** false = deterministic "Build from Note Outline" (0 network calls). */
  useAi?: boolean;
  maskSensitive?: boolean;
  layout?: MindmapLayout;
  stylePreset?: MindmapStylePreset;
}

export interface StudioMindmapGenerateResult {
  /** null when the scope has no public notes to map. */
  doc: MindmapDocument | null;
  privacy: StudioScopePrivacyInfo;
  usedAi: boolean;
  fallbackReason?: string;
}

export interface StudioMindmapBranchResult {
  doc: MindmapDocument;
  usedAi: boolean;
  changed: boolean;
  fallbackReason?: string;
}

export interface StudioQuizGenerateOptions {
  difficulty?: QuizDifficulty;
  questionCount?: number;
  language?: NoteLanguage;
  useAi?: boolean;
  maskSensitive?: boolean;
}

export interface StudioQuizGenerateResult {
  quiz: StudioQuizSet | null;
  privacy: StudioScopePrivacyInfo;
  usedAi: boolean;
  fallbackReason?: string;
}

export interface StudioFlashcardGenerateOptions {
  cardCount?: number;
  language?: NoteLanguage;
  useAi?: boolean;
  maskSensitive?: boolean;
  existingDeck?: StudioFlashcardDeck | null;
}

export interface StudioFlashcardGenerateResult {
  deck: StudioFlashcardDeck | null;
  privacy: StudioScopePrivacyInfo;
  usedAi: boolean;
  fallbackReason?: string;
}

export interface StudioReportGenerateOptions {
  templateId: ReportTemplateId;
  customization: ReportCustomization;
  existingDoc?: StudioReportDocument | null;
  useAi?: boolean;
  maskSensitive?: boolean;
}

export interface StudioReportGenerateResult {
  report: StudioReportDocument | null;
  privacy: StudioScopePrivacyInfo;
  usedAi: boolean;
  fallbackReason?: string;
}

export interface StudioReportSectionRegenOptions {
  instruction?: string;
  useAi?: boolean;
  maskSensitive?: boolean;
}

export interface StudioReportSectionRegenResult {
  report: StudioReportDocument;
  usedAi: boolean;
  changed: boolean;
  fallbackReason?: string;
}
