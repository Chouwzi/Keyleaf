import type { NoteLanguage } from '../shared/noteLanguage';
import type {
  MindmapDocument,
  MindmapLayout,
  MindmapStylePreset,
  StudioActionItem,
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
