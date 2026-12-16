import type { NoteLanguage } from '../shared/noteLanguage';
import type {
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
}
