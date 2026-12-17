import { formatCourseVocabulary } from '../../shared/courseVocabulary';
import {
  parseFormattedAnswerSegments,
  stripInlineFormatting,
  tableToMarkdown,
  type ParsedListTree,
} from '../../shared/noteFormatting';
import { filterPrivateNotesForExport } from '../../shared/notePrivacy';
import type {
  AiChatBridge,
  AiChatCreateThreadInput,
  AiChatNoteBlockDraft,
  AiChatScope,
  AiChatSendMessageOptions,
  AiChatSendMessageResult,
  AiChatStreamState,
  AiChatThinkingPreset,
  AiChatThread,
  AiChatTurn,
  AiChatUpdateThreadPatch,
} from '../aiChatTypes';
import type { CourseQaCitation } from '../courseQaTypes';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type { NoteBlock, StudioPreferences } from '../types';
import type { PcAiClientLike } from './pcAiPipeline';
import {
  buildAiChatRetrievalContext,
  formatRetrievalBlockLine,
  type AiChatRetrievalContext,
} from './pcAiChatRetrieval';
import { deriveThreadTitleFromPrompt, PcAiChatStore } from './pcAiChatStore';
import {
  extractCourseAnswerCitations,
  type CourseQaStoreReader,
  type PublicBlocksFilter,
} from './pcCourseQa';
import { applyThinkingPresetOverride } from './pcThinkingOptions';
import { cleanTutorAnswer, formatCitationTimestamp, type TutorChatMessage } from './pcTutorChat';

const MAX_PRIOR_TURNS = 8;
const MAX_PRIOR_TURN_CHARS = 2_400;
const VALID_ENTITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const AI_CHAT_HOSTED_GENERAL_ID = 'ai_chat_general';
export const AI_CHAT_HOSTED_LIBRARY_ID = 'ai_chat_library';
export const AI_CHAT_HOSTED_COURSE_ID = 'ai_chat_course';

export const AI_CHAT_EMPTY_NOTES_REPLY =
  'There are no notes available in this scope yet. Record or add notes first, or switch to General AI to chat freely.';

const GENERAL_SYSTEM_PROMPT = [
  'You are Keyleaf AI, a clear, accurate study and work assistant.',
  'Respond in the same language as the user (natural Vietnamese with full diacritics or English).',
  'Use clean headings, concise bullets, LaTeX math ($...$ or $$...$$), GFM tables, and fenced code blocks when helpful.',
  'Never invent citations to lecture notes when no note context is attached.',
].join('\n');

function serializeListTreeItem(
  tree: ParsedListTree,
  itemIndex: number,
  depth: number,
): string[] {
  const item = tree.items[itemIndex];
  if (!item) return [];
  const indent = '  '.repeat(depth);
  const start =
    tree.kind === 'numbered' && tree.explicitStart !== null && tree.explicitStart > 1
      ? tree.explicitStart
      : 1;
  const marker = tree.kind === 'numbered' ? `${start + itemIndex}. ` : '- ';
  const lines = [`${indent}${marker}${item.text.trim()}`];
  for (const child of item.children) {
    for (let c = 0; c < child.items.length; c += 1) {
      lines.push(...serializeListTreeItem(child, c, depth + 1));
    }
  }
  return lines;
}

/**
 * Converts an AI chat answer into atomic Keyleaf `NoteBlock` drafts (reusing `parseFormattedAnswerSegments`).
 * - `callout`: emits a single `callout(note)` summary card.
 * - `blocks`: emits structured `h2`/`h3`, `paragraph`, `bullet`, `numbered`, `code` (with `codeLang`),
 *   `math`, GFM tables stored as `paragraph` (per G1 invariant), and `divider` blocks.
 */
export function parseAiAnswerToNoteBlocks(
  answerMd: string,
  mode: 'blocks' | 'callout' = 'blocks',
): AiChatNoteBlockDraft[] {
  const trimmed = answerMd.trim();
  if (!trimmed) return [];

  if (mode === 'callout') {
    return [
      {
        type: 'callout',
        calloutKind: 'note',
        contentMd: trimmed,
        codeLang: null,
      },
    ];
  }

  const segments = parseFormattedAnswerSegments(trimmed);
  const blocks: AiChatNoteBlockDraft[] = [];

  for (const seg of segments) {
    switch (seg.kind) {
      case 'heading': {
        const text = (seg.rawText ?? '').trim();
        if (!text) break;
        blocks.push({
          type: seg.level === 2 ? 'h2' : 'h3',
          contentMd: text,
          codeLang: null,
          calloutKind: null,
        });
        break;
      }
      case 'paragraph': {
        const text = (seg.rawText ?? '').trim();
        if (!text) break;
        blocks.push({
          type: 'paragraph',
          contentMd: text,
          codeLang: null,
          calloutKind: null,
        });
        break;
      }
      case 'bullets': {
        if (seg.tree && seg.tree.items.length > 0) {
          for (let i = 0; i < seg.tree.items.length; i += 1) {
            const lines = serializeListTreeItem(seg.tree, i, 0);
            const content = lines.join('\n').trim();
            if (content) {
              blocks.push({ type: 'bullet', contentMd: content, codeLang: null, calloutKind: null });
            }
          }
        } else {
          for (const rawItem of seg.rawItems ?? []) {
            const clean = rawItem.trim();
            if (clean) {
              blocks.push({
                type: 'bullet',
                contentMd: `- ${clean}`,
                codeLang: null,
                calloutKind: null,
              });
            }
          }
        }
        break;
      }
      case 'numbered': {
        if (seg.tree && seg.tree.items.length > 0) {
          for (let i = 0; i < seg.tree.items.length; i += 1) {
            const lines = serializeListTreeItem(seg.tree, i, 0);
            const content = lines.join('\n').trim();
            if (content) {
              blocks.push({
                type: 'numbered',
                contentMd: content,
                codeLang: null,
                calloutKind: null,
              });
            }
          }
        } else {
          let num = 1;
          for (const rawItem of seg.rawItems ?? []) {
            const clean = rawItem.trim();
            if (clean) {
              blocks.push({
                type: 'numbered',
                contentMd: `${num}. ${clean}`,
                codeLang: null,
                calloutKind: null,
              });
              num += 1;
            }
          }
        }
        break;
      }
      case 'code': {
        const code = seg.code.trimEnd();
        if (!code.trim()) break;
        const lang = seg.language.trim() || 'text';
        blocks.push({
          type: 'code',
          contentMd: code,
          codeLang: lang,
          calloutKind: null,
        });
        break;
      }
      case 'visual': {
        const src = seg.source.trim();
        if (!src) break;
        blocks.push({
          type: 'code',
          contentMd: src,
          codeLang: seg.visualKind,
          calloutKind: null,
        });
        break;
      }
      case 'math': {
        const tex = seg.tex.trim();
        if (!tex) break;
        blocks.push({
          type: 'math',
          contentMd: tex,
          codeLang: null,
          calloutKind: null,
        });
        break;
      }
      case 'table': {
        // G1 invariant: GFM tables are stored as `paragraph` blocks (never a separate block type).
        const mdTable = tableToMarkdown(seg.table);
        if (mdTable.trim()) {
          blocks.push({
            type: 'paragraph',
            contentMd: mdTable,
            codeLang: null,
            calloutKind: null,
          });
        }
        break;
      }
      case 'divider': {
        blocks.push({
          type: 'divider',
          contentMd: '---',
          codeLang: null,
          calloutKind: null,
        });
        break;
      }
    }
  }

  return blocks.length > 0
    ? blocks
    : [{ type: 'paragraph', contentMd: trimmed, codeLang: null, calloutKind: null }];
}

function makeTurnId(prefix: 'u' | 'a', nowMs: number): string {
  return `aichat_${prefix}_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function buildGeneralMessages(
  priorTurns: readonly AiChatTurn[],
  question: string,
): TutorChatMessage[] {
  const messages: TutorChatMessage[] = [{ role: 'system', content: GENERAL_SYSTEM_PROMPT }];
  for (const turn of priorTurns.slice(-MAX_PRIOR_TURNS)) {
    if (!turn.contentMd.trim()) continue;
    messages.push({
      role: turn.role,
      content: turn.contentMd.slice(0, MAX_PRIOR_TURN_CHARS),
    });
  }
  messages.push({ role: 'user', content: question.trim() });
  return messages;
}

function buildGroundedMessages(
  context: AiChatRetrievalContext,
  priorTurns: readonly AiChatTurn[],
  question: string,
): TutorChatMessage[] {
  const vocabBlock = formatCourseVocabulary(context.glossaryHint);
  let scopeIntro: string;
  if (context.scope.kind === 'library') {
    scopeIntro = `You are Keyleaf AI, a thorough multi-course study assistant grounded across all courses (${context.lectures.length} sessions indexed).`;
  } else if (context.scope.kind === 'course') {
    scopeIntro = `You are Keyleaf AI, a thorough academic assistant for "${context.scopeLabel}" (${context.lectures.length} sessions indexed).`;
  } else {
    scopeIntro = `You are Keyleaf AI, a thorough academic assistant focused on the lecture "${context.scopeLabel}".`;
  }

  const systemPrompt = [
    scopeIntro,
    'Answer strictly using the provided lecture notes and syllabus index below. Never invent facts, lectures, or timestamps.',
    'Reply in the same language as the user question (natural Vietnamese with full diacritics or English).',
    'Use crisp headings, structured lists, LaTeX math ($...$ or $$...$$), code blocks, and GFM tables when helpful.',
    'Cite every key point inline using exact reference tags: [L2 04:14] when a timestamp is shown on the source note, or [L2] when no timestamp is shown.',
    'This is read-only research chat: never emit JSON patches or edit commands.',
    vocabBlock ? `Course vocabulary:\n${vocabBlock}` : '',
    '',
    context.promptText,
  ]
    .filter(Boolean)
    .join('\n');

  const messages: TutorChatMessage[] = [{ role: 'system', content: systemPrompt }];
  for (const turn of priorTurns.slice(-MAX_PRIOR_TURNS)) {
    if (!turn.contentMd.trim()) continue;
    messages.push({
      role: turn.role,
      content: turn.contentMd.slice(0, MAX_PRIOR_TURN_CHARS),
    });
  }
  messages.push({ role: 'user', content: question.trim() });
  return messages;
}

function resolveValidHostedEntityId(candidate: string | undefined, fallback: string): string {
  if (candidate && VALID_ENTITY_ID_RE.test(candidate)) {
    return candidate;
  }
  return fallback;
}

function buildHostedGroundedPayload(
  context: AiChatRetrievalContext,
  priorTurns: readonly AiChatTurn[],
  question: string,
): {
  lectureId: string;
  syntheticBlocks: NoteBlock[];
  scopedQuestion: string;
} {
  const anchorLecture = context.lectures[context.lectures.length - 1]?.lecture;
  let lectureId: string;
  if (context.scope.kind === 'library') {
    lectureId = AI_CHAT_HOSTED_LIBRARY_ID;
  } else if (context.scope.kind === 'lecture') {
    lectureId = resolveValidHostedEntityId(context.scope.lectureId, AI_CHAT_HOSTED_COURSE_ID);
  } else {
    lectureId = resolveValidHostedEntityId(anchorLecture?.id, AI_CHAT_HOSTED_COURSE_ID);
  }

  const syntheticBlocks: NoteBlock[] = context.budgetedBlocks.map((item, idx) => ({
    ...item.block,
    id: `aichat_${item.refId}_${idx + 1}`,
    lectureId,
    sortKey: item.block.sortKey || `a${idx + 1}`,
    contentMd: formatRetrievalBlockLine(item.refId, item.lecture, item.block),
  }));

  const historySummary = priorTurns
    .slice(-4)
    .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.contentMd.slice(0, 400)}`)
    .join('\n');

  const scopedQuestion = [
    `[Read-only AI research chat across "${context.scopeLabel}".`,
    context.globalIndexText,
    'Cite sources inline as [L1 04:14] or [L1]. Do not edit notes.]',
    historySummary ? `Recent conversation:\n${historySummary}` : '',
    question.trim(),
  ]
    .filter(Boolean)
    .join('\n');

  return { lectureId, syntheticBlocks, scopedQuestion };
}

function buildHostedGeneralQuestion(
  priorTurns: readonly AiChatTurn[],
  question: string,
): string {
  const historySummary = priorTurns
    .slice(-6)
    .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.contentMd.slice(0, 500)}`)
    .join('\n');
  return [
    '[General AI conversation mode (no note context attached). Answer directly in the user language. Do not edit notes.]',
    historySummary ? `Recent conversation:\n${historySummary}` : '',
    question.trim(),
  ]
    .filter(Boolean)
    .join('\n');
}

function linkAbortSignals(
  internal: AbortController,
  external?: AbortSignal,
): () => void {
  if (!external) return () => {};
  if (external.aborted) {
    internal.abort(external.reason);
    return () => {};
  }
  const onAbort = () => internal.abort(external.reason);
  external.addEventListener('abort', onAbort, { once: true });
  return () => external.removeEventListener('abort', onAbort);
}

export interface PcAiChatEngineOptions {
  store: CourseQaStoreReader;
  chatStore?: PcAiChatStore;
  aiClient?: PcAiClientLike;
  hosted?: {
    isActive: () => boolean;
    bridge?: HostedSynthesisBridge | null;
    getBridge?: () => HostedSynthesisBridge | null;
    getPreferences: () => Partial<StudioPreferences> & { noteLanguage?: string };
    getRevision: () => number;
    onFallbackModel?: (slot: 'fast' | 'deep', model: string | null) => void;
  };
  ensureSecretsHydrated?: () => Promise<void>;
  filterPublicBlocks?: PublicBlocksFilter;
  clock?: () => number;
  mockMode?: boolean;
  /** Optional artificial delay (ms) in mock mode for deterministic streaming/abort testing. */
  mockStreamDelayMs?: number;
}

/**
 * Unified 4-scope streaming AI Chat engine supporting Personal BYOK, Hosted Cloud (`C1`),
 * and deterministic Mock/Demo modes with strict fail-closed privacy (`filterPrivateNotesForExport`)
 * and clean mid-stream `AbortSignal` Stop handling (`C1`, `C4`).
 */
export class PcAiChatEngine implements AiChatBridge {
  readonly chatStore: PcAiChatStore;
  private readonly store: CourseQaStoreReader;
  private readonly aiClient?: PcAiClientLike;
  private readonly hosted?: PcAiChatEngineOptions['hosted'];
  private readonly ensureSecretsHydrated?: () => Promise<void>;
  private readonly filterPublicBlocks: PublicBlocksFilter;
  private readonly clock: () => number;
  private readonly mockMode: boolean;
  private readonly mockStreamDelayMs: number;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly streamListeners = new Set<(state: AiChatStreamState | null) => void>();
  private currentStream: AiChatStreamState | null = null;
  private scopeGeneration = 0;

  constructor(options: PcAiChatEngineOptions) {
    this.store = options.store;
    this.chatStore =
      options.chatStore ??
      new PcAiChatStore({
        forceMemory: Boolean(options.mockMode),
        clock: options.clock,
      });
    this.aiClient = options.aiClient;
    this.hosted = options.hosted;
    this.ensureSecretsHydrated = options.ensureSecretsHydrated;
    this.filterPublicBlocks = options.filterPublicBlocks ?? filterPrivateNotesForExport;
    this.clock = options.clock ?? (() => Date.now());
    this.mockMode = Boolean(options.mockMode);
    this.mockStreamDelayMs = Math.max(0, options.mockStreamDelayMs ?? 0);
  }

  private publishStream(next: AiChatStreamState | null): void {
    if (
      this.currentStream === next ||
      (this.currentStream &&
        next &&
        this.currentStream.threadId === next.threadId &&
        this.currentStream.phase === next.phase &&
        this.currentStream.text === next.text)
    ) {
      return;
    }
    this.currentStream = next;
    for (const listener of this.streamListeners) {
      listener(next);
    }
  }

  subscribeStream(listener: (state: AiChatStreamState | null) => void): () => void {
    this.streamListeners.add(listener);
    return () => {
      this.streamListeners.delete(listener);
    };
  }

  subscribeThreads(listener: (threads: readonly AiChatThread[]) => void): () => void {
    return this.chatStore.subscribeThreads(listener);
  }

  listThreads(): Promise<readonly AiChatThread[]> {
    return this.chatStore.listThreads();
  }

  getThread(threadId: string): Promise<AiChatThread | null> {
    return this.chatStore.getThread(threadId);
  }

  createThread(input: AiChatCreateThreadInput): Promise<AiChatThread> {
    return this.chatStore.createThread(input);
  }

  updateThreadMeta(
    threadId: string,
    patch: AiChatUpdateThreadPatch,
  ): Promise<AiChatThread | null> {
    if (patch.scope !== undefined) {
      this.abortThread(threadId);
    }
    return this.chatStore.updateThreadMeta(threadId, patch);
  }

  deleteThread(threadId: string): Promise<boolean> {
    this.abortThread(threadId);
    return this.chatStore.deleteThread(threadId);
  }

  searchThreads(query: string): Promise<readonly AiChatThread[]> {
    return this.chatStore.searchThreads(query);
  }

  abortThread(threadId: string): void {
    const controller = this.activeControllers.get(threadId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(threadId);
    }
    if (this.currentStream?.threadId === threadId) {
      this.publishStream(null);
    }
  }

  abortAll(): void {
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
    this.publishStream(null);
  }

  /** Cross-account isolation (#221 parity): aborts active streams and switches chat persistence scope. */
  setUserScope(userId: string | null): void {
    this.scopeGeneration += 1;
    this.abortAll();
    this.chatStore.setUserScope(userId);
  }

  async handleCourseDeleted(
    courseId: string,
    deletedLectureIds: readonly string[] = [],
  ): Promise<void> {
    const startGen = this.scopeGeneration;
    const courseSet = new Set([courseId]);
    const lectureSet = new Set(deletedLectureIds);
    const threads = await this.chatStore.listThreads();
    if (this.scopeGeneration !== startGen) return;
    for (const thread of threads) {
      if (
        thread.scope.kind === 'library' ||
        (thread.scope.kind === 'course' && thread.scope.courseId === courseId) ||
        (thread.scope.kind === 'lecture' &&
          (thread.scope.courseId === courseId || lectureSet.has(thread.scope.lectureId)))
      ) {
        this.abortThread(thread.id);
      }
    }
    if (this.scopeGeneration !== startGen) return;
    await this.chatStore.healDeletedEntities(courseSet, lectureSet);
  }

  async handleLectureDeleted(lectureId: string): Promise<void> {
    const startGen = this.scopeGeneration;
    const lectureSet = new Set([lectureId]);
    const threads = await this.chatStore.listThreads();
    if (this.scopeGeneration !== startGen) return;
    for (const thread of threads) {
      if (
        thread.scope.kind === 'library' ||
        thread.scope.kind === 'course' ||
        (thread.scope.kind === 'lecture' && thread.scope.lectureId === lectureId)
      ) {
        this.abortThread(thread.id);
      }
    }
    if (this.scopeGeneration !== startGen) return;
    await this.chatStore.healDeletedEntities(new Set(), lectureSet);
  }

  private resolveEffectiveScope(requested: AiChatScope): {
    scope: AiChatScope;
    healed: boolean;
  } {
    if (requested.kind === 'general' || requested.kind === 'library') {
      return { scope: requested, healed: false };
    }
    const courses = this.store.getCourses();
    if (requested.kind === 'course') {
      if (courses.some((c) => c.id === requested.courseId)) {
        return { scope: requested, healed: false };
      }
      return { scope: { kind: 'general' }, healed: true };
    }
    const lectures = this.store.getLectures();
    const exists =
      courses.some((c) => c.id === requested.courseId) &&
      lectures.some((l) => l.id === requested.lectureId && l.courseId === requested.courseId);
    return exists ? { scope: requested, healed: false } : { scope: { kind: 'general' }, healed: true };
  }

  async sendMessage(options: AiChatSendMessageOptions): Promise<AiChatSendMessageResult> {
    const startGen = this.scopeGeneration;
    // Guardrail C4: always abort any prior active stream on this thread before branching/resending
    this.abortThread(options.threadId);

    if (this.ensureSecretsHydrated) {
      await this.ensureSecretsHydrated();
    }

    const makeAbortedPlaceholder = (): AiChatThread => {
      const now = this.clock();
      return {
        id: options.threadId,
        title: 'New chat',
        scope: options.scope,
        thinkingPreset: options.thinkingPreset ?? 'auto',
        pinned: false,
        createdAt: now,
        updatedAt: now,
        turns: [],
      };
    };

    if (this.scopeGeneration !== startGen) {
      return { thread: makeAbortedPlaceholder(), aborted: true };
    }

    const existing = await this.chatStore.getThread(options.threadId);
    if (this.scopeGeneration !== startGen) {
      return { thread: existing ?? makeAbortedPlaceholder(), aborted: true };
    }
    const { scope: effectiveScope, healed: sourceRemovedNotice } = this.resolveEffectiveScope(
      options.scope,
    );
    const thinkingPreset: AiChatThinkingPreset =
      options.thinkingPreset ?? existing?.thinkingPreset ?? 'auto';

    let thread: AiChatThread =
      existing ??
      (await this.chatStore.createThread({
        scope: effectiveScope,
        thinkingPreset,
      }));
    if (this.scopeGeneration !== startGen) {
      return { thread, aborted: true };
    }

    let baseTurns = [...thread.turns];
    let effectiveQuestion = options.question.trim();

    if (options.regenerateLast) {
      if (baseTurns.length > 0 && baseTurns[baseTurns.length - 1]!.role === 'assistant') {
        baseTurns = baseTurns.slice(0, -1);
      }
      if (baseTurns.length > 0 && baseTurns[baseTurns.length - 1]!.role === 'user') {
        if (!effectiveQuestion) {
          effectiveQuestion = baseTurns[baseTurns.length - 1]!.contentMd.trim();
        }
        baseTurns = baseTurns.slice(0, -1);
      }
    } else if (
      typeof options.truncateFromIndex === 'number' &&
      Number.isInteger(options.truncateFromIndex) &&
      options.truncateFromIndex >= 0 &&
      options.truncateFromIndex <= baseTurns.length
    ) {
      baseTurns = baseTurns.slice(0, options.truncateFromIndex);
    }

    if (!effectiveQuestion) {
      return { thread, ...(sourceRemovedNotice ? { sourceRemovedNotice: true } : {}) };
    }

    const now = this.clock();
    const userTurn: AiChatTurn = {
      id: makeTurnId('u', now),
      role: 'user',
      contentMd: effectiveQuestion,
      createdAt: now,
      scopeSnapshot: effectiveScope,
      thinkingUsed: thinkingPreset,
    };

    const nextTitle =
      baseTurns.length === 0 && (!thread.title || thread.title === 'New chat')
        ? deriveThreadTitleFromPrompt(effectiveQuestion)
        : thread.title;

    if (this.scopeGeneration !== startGen) {
      return { thread, aborted: true };
    }

    // Persist optimistic user turn before streaming so history stays consistent
    thread = await this.chatStore.saveThread({
      ...thread,
      title: nextTitle,
      scope: effectiveScope,
      thinkingPreset,
      turns: [...baseTurns, userTurn],
      updatedAt: now,
    });
    if (this.scopeGeneration !== startGen) {
      return { thread, aborted: true };
    }

    // Retrieve note context for grounded scopes (General AI skips note access completely!)
    let retrieval: AiChatRetrievalContext | null = null;
    if (effectiveScope.kind !== 'general') {
      retrieval = buildAiChatRetrievalContext({
        store: this.store,
        scope: effectiveScope,
        question: effectiveQuestion,
        filterPublicBlocks: this.filterPublicBlocks,
      });

      if (!retrieval || retrieval.lectures.length === 0) {
        if (this.scopeGeneration !== startGen) {
          return { thread, aborted: true };
        }
        const endNow = this.clock();
        const emptyTurn: AiChatTurn = {
          id: makeTurnId('a', endNow + 1),
          role: 'assistant',
          contentMd: AI_CHAT_EMPTY_NOTES_REPLY,
          createdAt: endNow + 1,
          lecturesUsed: 0,
          groundedSources: [],
          scopeSnapshot: effectiveScope,
          thinkingUsed: thinkingPreset,
        };
        const saved = await this.chatStore.saveThread({
          ...thread,
          turns: [...baseTurns, userTurn, emptyTurn],
          updatedAt: endNow + 1,
        });
        return {
          thread: saved,
          emptyNotes: true,
          ...(sourceRemovedNotice ? { sourceRemovedNotice: true } : {}),
        };
      }
    }

    const controller = new AbortController();
    this.activeControllers.set(thread.id, controller);
    const unlinkExternal = linkAbortSignals(controller, options.signal);

    let streamedText = '';
    this.publishStream({ threadId: thread.id, phase: 'thinking', text: '' });

    try {
      let rawAnswerMd = '';
      let aborted = false;

      if (this.mockMode) {
        const mockRes = await this.runMockResponse({
          threadId: thread.id,
          scope: effectiveScope,
          question: effectiveQuestion,
          retrieval,
          thinkingPreset,
          signal: controller.signal,
          onPartial: (partial) => {
            streamedText = partial;
            this.publishStream({ threadId: thread.id, phase: 'content', text: partial });
          },
        });
        rawAnswerMd = mockRes.rawAnswerMd;
        aborted = mockRes.aborted;
      } else if (this.hosted && this.hosted.isActive()) {
        const hostedBridge = this.hosted.getBridge ? this.hosted.getBridge() : this.hosted.bridge;
        const settings = this.store.getInternalSettings?.();
        if (!settings || !hostedBridge) {
          throw new Error('Ask AI is not configured right now.');
        }
        const effectiveSettings = applyThinkingPresetOverride(settings, thinkingPreset);
        const askInput =
          effectiveScope.kind === 'general'
            ? {
                lectureId: AI_CHAT_HOSTED_GENERAL_ID,
                question: buildHostedGeneralQuestion(baseTurns, effectiveQuestion),
                settings: effectiveSettings,
                preferences: this.hosted.getPreferences(),
                courseGlossary: '',
                recentTranscripts: [] as string[],
                existingBlocks: [] as NoteBlock[],
                nextRevision: this.hosted.getRevision() + 1,
                signal: controller.signal,
              }
            : (() => {
                const payload = buildHostedGroundedPayload(retrieval!, baseTurns, effectiveQuestion);
                return {
                  lectureId: payload.lectureId,
                  question: payload.scopedQuestion,
                  settings: effectiveSettings,
                  preferences: this.hosted.getPreferences(),
                  courseGlossary: retrieval!.glossaryHint,
                  recentTranscripts: [] as string[],
                  existingBlocks: payload.syntheticBlocks,
                  nextRevision: this.hosted.getRevision() + 1,
                  signal: controller.signal,
                };
              })();

        const askRes = await hostedBridge.askQuestion(askInput);
        this.hosted.onFallbackModel?.('deep', askRes.fallbackModelUsed);
        rawAnswerMd = askRes.answerMd;
        aborted = Boolean(askRes.aborted || controller.signal.aborted);
      } else {
        if (!this.aiClient?.askLectureQuestion || !this.store.getInternalSettings) {
          throw new Error('Ask AI is not configured right now.');
        }
        const storedSettings = this.store.getInternalSettings();
        const effectiveSettings = applyThinkingPresetOverride(storedSettings, thinkingPreset);
        const messages =
          effectiveScope.kind === 'general'
            ? buildGeneralMessages(baseTurns, effectiveQuestion)
            : buildGroundedMessages(retrieval!, baseTurns, effectiveQuestion);

        const res = await this.aiClient.askLectureQuestion(
          effectiveSettings,
          messages,
          (ev) => {
            if (controller.signal.aborted) return;
            if (ev.phase === 'thinking') {
              this.publishStream({ threadId: thread.id, phase: 'thinking', text: '' });
            } else {
              const cleanedPartial = ev.text.trimStart();
              streamedText = cleanedPartial;
              this.publishStream({
                threadId: thread.id,
                phase: 'content',
                text: cleanedPartial,
              });
            }
          },
          controller.signal,
        );
        rawAnswerMd = res.answerMd || streamedText;
        aborted = Boolean(res.aborted || controller.signal.aborted);
      }

      const cleaned = cleanTutorAnswer(rawAnswerMd || streamedText);
      let displayAnswerMd = cleaned;
      let citations: CourseQaCitation[] = [];

      if (retrieval && cleaned) {
        const extracted = extractCourseAnswerCitations(cleaned, retrieval.refToLecture, {
          includeCourseTitle: effectiveScope.kind === 'library',
        });
        displayAnswerMd = extracted.displayAnswerMd;
        citations = extracted.citations;
      }

      const endNow = this.clock();
      if (this.scopeGeneration !== startGen) {
        return {
          thread,
          aborted: true,
        };
      }
      if (aborted) {
        if (displayAnswerMd.trim().length > 0) {
          const partialTurn: AiChatTurn = {
            id: makeTurnId('a', endNow + 1),
            role: 'assistant',
            contentMd: displayAnswerMd,
            createdAt: endNow + 1,
            ...(citations.length > 0 ? { citations } : {}),
            ...(retrieval
              ? {
                  groundedSources: retrieval.groundedSources,
                  lecturesUsed: retrieval.lecturesUsed,
                }
              : {}),
            scopeSnapshot: effectiveScope,
            thinkingUsed: thinkingPreset,
            aborted: true,
          };
          const saved = await this.chatStore.saveThread({
            ...thread,
            turns: [...baseTurns, userTurn, partialTurn],
            updatedAt: endNow + 1,
          });
          return {
            thread: saved,
            aborted: true,
            ...(sourceRemovedNotice ? { sourceRemovedNotice: true } : {}),
          };
        }
        return {
          thread,
          aborted: true,
          ...(sourceRemovedNotice ? { sourceRemovedNotice: true } : {}),
        };
      }

      const assistantTurn: AiChatTurn = {
        id: makeTurnId('a', endNow + 1),
        role: 'assistant',
        contentMd: displayAnswerMd || 'No answer returned.',
        createdAt: endNow + 1,
        ...(citations.length > 0 ? { citations } : {}),
        ...(retrieval
          ? {
              groundedSources: retrieval.groundedSources,
              lecturesUsed: retrieval.lecturesUsed,
            }
          : {}),
        scopeSnapshot: effectiveScope,
        thinkingUsed: thinkingPreset,
      };

      const saved = await this.chatStore.saveThread({
        ...thread,
        turns: [...baseTurns, userTurn, assistantTurn],
        updatedAt: endNow + 1,
      });
      return {
        thread: saved,
        ...(sourceRemovedNotice ? { sourceRemovedNotice: true } : {}),
      };
    } catch (err) {
      if (this.scopeGeneration !== startGen) {
        return { thread, aborted: true };
      }
      if (controller.signal.aborted) {
        const partial = cleanTutorAnswer(streamedText);
        if (partial.length > 0) {
          const endNow = this.clock();
          const extracted = retrieval
            ? extractCourseAnswerCitations(partial, retrieval.refToLecture, {
                includeCourseTitle: effectiveScope.kind === 'library',
              })
            : { displayAnswerMd: partial, citations: [] };
          const partialTurn: AiChatTurn = {
            id: makeTurnId('a', endNow + 1),
            role: 'assistant',
            contentMd: extracted.displayAnswerMd,
            createdAt: endNow + 1,
            ...(extracted.citations.length > 0 ? { citations: extracted.citations } : {}),
            ...(retrieval
              ? {
                  groundedSources: retrieval.groundedSources,
                  lecturesUsed: retrieval.lecturesUsed,
                }
              : {}),
            scopeSnapshot: effectiveScope,
            thinkingUsed: thinkingPreset,
            aborted: true,
          };
          const saved = await this.chatStore.saveThread({
            ...thread,
            turns: [...baseTurns, userTurn, partialTurn],
            updatedAt: endNow + 1,
          });
          return {
            thread: saved,
            aborted: true,
            ...(sourceRemovedNotice ? { sourceRemovedNotice: true } : {}),
          };
        }
        return {
          thread,
          aborted: true,
          ...(sourceRemovedNotice ? { sourceRemovedNotice: true } : {}),
        };
      }
      // Restore prior turns if request failed so the user can retry without duplicates
      await this.chatStore.saveThread({
        ...thread,
        turns: baseTurns,
      });
      throw err;
    } finally {
      unlinkExternal();
      if (this.activeControllers.get(thread.id) === controller) {
        this.activeControllers.delete(thread.id);
      }
      if (this.currentStream?.threadId === thread.id) {
        this.publishStream(null);
      }
    }
  }

  private async runMockResponse(params: {
    threadId: string;
    scope: AiChatScope;
    question: string;
    retrieval: AiChatRetrievalContext | null;
    thinkingPreset: AiChatThinkingPreset;
    signal: AbortSignal;
    onPartial: (text: string) => void;
  }): Promise<{ rawAnswerMd: string; aborted: boolean }> {
    const { scope, question, retrieval, thinkingPreset, signal, onPartial } = params;
    let fullText: string;

    if (scope.kind === 'general') {
      const depthNote =
        thinkingPreset === 'deep'
          ? 'Here is a step-by-step breakdown:'
          : thinkingPreset === 'fast'
            ? 'Quick answer:'
            : 'Here is a clear overview:';
      fullText = [
        `## ${question.slice(0, 64)}`,
        '',
        depthNote,
        '',
        `- Key concept related to "${question}".`,
        '- You can switch scope anytime to ask across your courses or a specific lecture.',
      ].join('\n');
    } else if (retrieval && retrieval.budgetedBlocks.length > 0) {
      const topByLecture = new Map<
        string,
        { refId: string; block: NoteBlock; lecture: { durationMs: number } }
      >();
      for (const item of retrieval.budgetedBlocks) {
        if (!topByLecture.has(item.refId)) {
          topByLecture.set(item.refId, item);
        }
        if (topByLecture.size >= 3) break;
      }
      const bullets: string[] = [];
      for (const item of topByLecture.values()) {
        const snippet = stripInlineFormatting(item.block.contentMd).slice(0, 140);
        const tag =
          item.lecture.durationMs > 0 || item.block.audioStartMs > 0
            ? `[${item.refId} ${formatCitationTimestamp(item.block.audioStartMs)}]`
            : `[${item.refId}]`;
        bullets.push(`- ${snippet} ${tag}`);
      }
      fullText = [
        `Based on your notes in **${retrieval.scopeLabel}**:`,
        '',
        ...bullets,
      ].join('\n');
    } else {
      fullText = AI_CHAT_EMPTY_NOTES_REPLY;
    }

    if (signal.aborted) {
      return { rawAnswerMd: '', aborted: true };
    }

    if (this.mockStreamDelayMs > 0) {
      const mid = Math.max(1, Math.floor(fullText.length / 2));
      const firstHalf = fullText.slice(0, mid);
      onPartial(firstHalf);
      const abortedDuringDelay = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve(false);
        }, this.mockStreamDelayMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve(true);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
      if (abortedDuringDelay || signal.aborted) {
        return { rawAnswerMd: firstHalf, aborted: true };
      }
    }

    onPartial(fullText);
    return { rawAnswerMd: fullText, aborted: false };
  }
}
