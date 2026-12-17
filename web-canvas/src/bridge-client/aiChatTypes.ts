import type { AiChatScope, AiChatThinkingPreset } from '../shared/workspaceIntents';
import type { CourseQaCitation, CourseQaTurn } from './courseQaTypes';
import type { BlockType, CalloutKind } from './types';

export type { AiChatScope, AiChatThinkingPreset };

export interface AiChatGroundedSource {
  courseId: string;
  courseTitle: string;
  lectureId: string;
  lectureTitle: string;
  matchedPassages: number;
}

export interface AiChatTurn {
  id: string;
  role: 'user' | 'assistant';
  contentMd: string;
  createdAt: number;
  citations?: readonly CourseQaCitation[];
  groundedSources?: readonly AiChatGroundedSource[];
  lecturesUsed?: number;
  scopeSnapshot?: AiChatScope;
  thinkingUsed?: AiChatThinkingPreset;
  aborted?: boolean;
}

export interface AiChatThread {
  id: string;
  title: string;
  pinned: boolean;
  scope: AiChatScope;
  thinkingPreset: AiChatThinkingPreset;
  turns: AiChatTurn[];
  createdAt: number;
  updatedAt: number;
}

export interface AiChatStreamState {
  threadId: string;
  phase: 'thinking' | 'content';
  text: string;
}

export interface AiChatCreateThreadInput {
  scope: AiChatScope;
  thinkingPreset?: AiChatThinkingPreset;
  title?: string;
  seedTurns?: readonly CourseQaTurn[];
  seedFromKey?: string;
}

export interface AiChatUpdateThreadPatch {
  title?: string;
  pinned?: boolean;
  scope?: AiChatScope;
  thinkingPreset?: AiChatThinkingPreset;
}

export interface AiChatSendMessageOptions {
  threadId: string;
  scope: AiChatScope;
  question: string;
  thinkingPreset?: AiChatThinkingPreset;
  signal?: AbortSignal;
  /** When editing a prior user turn, drop turns at and after this index before sending. */
  truncateFromIndex?: number;
  /** When regenerating, drop the trailing assistant reply and re-run its preceding user prompt. */
  regenerateLast?: boolean;
}

export interface AiChatSendMessageResult {
  thread: AiChatThread;
  aborted?: boolean;
  emptyNotes?: boolean;
  sourceRemovedNotice?: boolean;
}

export interface AiChatNoteBlockDraft {
  type: BlockType;
  contentMd: string;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
}

export interface AiChatBridge {
  listThreads(): Promise<readonly AiChatThread[]>;
  getThread(threadId: string): Promise<AiChatThread | null>;
  createThread(input: AiChatCreateThreadInput): Promise<AiChatThread>;
  updateThreadMeta(threadId: string, patch: AiChatUpdateThreadPatch): Promise<AiChatThread | null>;
  deleteThread(threadId: string): Promise<boolean>;
  searchThreads(query: string): Promise<readonly AiChatThread[]>;
  sendMessage(options: AiChatSendMessageOptions): Promise<AiChatSendMessageResult>;
  abortThread?(threadId: string): void;
  subscribeStream?(listener: (state: AiChatStreamState | null) => void): () => void;
  subscribeThreads?(listener: (threads: readonly AiChatThread[]) => void): () => void;
}
