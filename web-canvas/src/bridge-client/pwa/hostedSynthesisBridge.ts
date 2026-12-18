import { sanitizeSuggestedQuestions } from '../../shared/askSuggestionsStore';
import { normalizeOpContentToAtomicBlocks } from '../../shared/markdownBlockNormalizer';
import type {
  BlockDelta,
  BlockType,
  CalloutKind,
  EndpointHealthResult,
  NoteSummaryStyle,
  StudioPreferences,
} from '../hostLink';
import type { QaCitation } from '../transport';
import { DEFAULT_AI_MODEL, type AppSettings, type NoteBlock } from '../types';
import {
  formatScreenCaptureStub,
  isScreenCaptureBlock,
  type VisualCue,
} from '../../shared/screenCapturePayload';
import {
  CLOUD_SYNC_USER_MESSAGES,
  CloudSyncClient,
  CloudSyncError,
  type CloudSanitizedBlockMutation,
  type CloudSanitizedBlockPayload,
  type CloudSynthesisAction,
  type CloudSynthesisContextBlock,
  type CloudSynthesisPriorTurn,
  type CloudSynthesisRequest,
  type CloudSynthesisResult,
  type CloudVisualGroundingActiveEntityInput,
  type CloudVisualGroundingCueInput,
  type CloudVisualGroundingFrameInput,
  type CloudVisualGroundingMode,
  type CloudVisualGroundingRequest,
  type CloudVisualGroundingResult,
} from './cloudSyncClient';

export type {
  CloudVisualGroundingActiveEntityInput,
  CloudVisualGroundingCueInput,
  CloudVisualGroundingFrameInput,
  CloudVisualGroundingMode,
  CloudVisualGroundingRequest,
  CloudVisualGroundingResult,
};

export interface HostedSynthesisBridgeOptions {
  client: CloudSyncClient;
  clock?: () => number;
}

export interface HostedChunkSynthesisInput {
  lectureId: string;
  wavBytes: Uint8Array;
  startMs: number;
  endMs: number;
  settings: Pick<AppSettings, 'liveModel'>;
  preferences?: Partial<StudioPreferences> & { noteLanguage?: string };
  courseGlossary?: string;
  transcriptHint?: string;
  existingBlocks: readonly NoteBlock[];
  protectedBlockIds?: ReadonlySet<string>;
  nextRevision: number;
  enableVisualCues?: boolean;
  stream?: boolean;
  signal?: AbortSignal;
}

export interface HostedChunkSynthesisOutput {
  verbatimTranscript: string;
  deltas: BlockDelta[];
  model: string;
  skippedLockedBlockIds: string[];
  fallbackModelUsed: string | null;
  visualCues: VisualCue[];
}

export interface HostedVisualGroundingInput extends CloudVisualGroundingRequest {
  signal?: AbortSignal;
}

export interface HostedPolishInput {
  lectureId: string;
  settings: Pick<AppSettings, 'consolidatorModel'>;
  preferences?: Partial<StudioPreferences> & { noteLanguage?: string };
  courseGlossary?: string;
  fullTranscript?: string;
  existingBlocks: readonly NoteBlock[];
  protectedBlockIds?: ReadonlySet<string>;
  nextRevision: number;
  signal?: AbortSignal;
}

export interface HostedPolishOutput {
  deltas: BlockDelta[];
  model: string;
  skippedLockedBlockIds: string[];
  fallbackModelUsed: string | null;
  suggestedQuestions?: string[];
}

export interface HostedAskInput {
  lectureId: string;
  question: string;
  priorTurns?: readonly CloudSynthesisPriorTurn[];
  allowUserLocked?: boolean;
  settings: Pick<AppSettings, 'consolidatorModel'>;
  preferences?: Partial<StudioPreferences> & { noteLanguage?: string };
  courseGlossary?: string;
  recentTranscripts?: readonly string[];
  existingBlocks: readonly NoteBlock[];
  protectedBlockIds?: ReadonlySet<string>;
  nextRevision: number;
  signal?: AbortSignal;
}

export interface HostedAskOutput {
  answerMd: string;
  citations: QaCitation[];
  deltas: BlockDelta[];
  model: string;
  skippedLockedBlockIds: string[];
  fallbackModelUsed: string | null;
  aborted?: boolean;
}

export function convertBlocksToCloudContext(
  blocks: readonly NoteBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): CloudSynthesisContextBlock[] {
  return blocks
    .filter((b) => b.status !== 'retracted' && !protectedBlockIds?.has(b.id))
    .map((b) => ({
      id: b.id,
      sortKey: b.sortKey,
      type: b.type,
      contentMd: isScreenCaptureBlock(b) ? formatScreenCaptureStub(b) : b.contentMd,
      status: b.status,
      codeLang: b.codeLang,
      calloutKind: b.calloutKind,
      audioStartMs: b.audioStartMs,
      audioEndMs: b.audioEndMs,
      revision: b.revision,
    }));
}

const VALID_BLOCK_TYPES: ReadonlySet<BlockType> = new Set([
  'h1',
  'h2',
  'h3',
  'paragraph',
  'bullet',
  'numbered',
  'callout',
  'code',
  'math',
  'divider',
  'audio_bookmark',
]);

const VALID_CALLOUT_KINDS: ReadonlySet<CalloutKind> = new Set([
  'definition',
  'warning',
  'exam_tip',
  'note',
]);

function materializeNoteBlock(
  lectureId: string,
  payload: CloudSanitizedBlockPayload | null | undefined,
  existing: NoteBlock | undefined,
  options: {
    nextRevision: number;
    nowMs: number;
    defaultAudioStartMs: number;
    defaultAudioEndMs: number;
  },
): NoteBlock | null {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.id !== 'string' || payload.id.trim().length === 0) return null;
  if (typeof payload.type !== 'string' || !VALID_BLOCK_TYPES.has(payload.type)) return null;
  if (typeof payload.contentMd !== 'string') return null;

  let safeStatus: NoteBlock['status'] = 'draft';
  if (payload.status === 'draft' || payload.status === 'stable') {
    safeStatus = payload.status;
  } else if (existing?.status === 'stable') {
    safeStatus = 'stable';
  }

  const modelTimestampUnset =
    !existing &&
    options.defaultAudioStartMs > 0 &&
    payload.audioStartMs === 0 &&
    payload.audioEndMs === 0;
  const audioStartMs =
    !modelTimestampUnset &&
    typeof payload.audioStartMs === 'number' &&
    Number.isFinite(payload.audioStartMs) &&
    payload.audioStartMs >= 0
      ? payload.audioStartMs
      : existing?.audioStartMs ?? options.defaultAudioStartMs;
  const audioEndMs =
    !modelTimestampUnset &&
    typeof payload.audioEndMs === 'number' &&
    Number.isFinite(payload.audioEndMs) &&
    payload.audioEndMs >= audioStartMs
      ? payload.audioEndMs
      : Math.max(audioStartMs, existing?.audioEndMs ?? options.defaultAudioEndMs);

  const safeCodeLang =
    typeof payload.codeLang === 'string' && payload.codeLang.trim().length > 0
      ? payload.codeLang
      : null;
  const safeCalloutKind: CalloutKind | null =
    typeof payload.calloutKind === 'string' && VALID_CALLOUT_KINDS.has(payload.calloutKind)
      ? payload.calloutKind
      : null;

  return {
    id: payload.id,
    lectureId,
    sortKey:
      typeof payload.sortKey === 'string' && payload.sortKey.length > 0
        ? payload.sortKey
        : existing?.sortKey ?? '',
    type: payload.type,
    contentMd: payload.contentMd,
    codeLang: safeCodeLang,
    calloutKind: safeCalloutKind,
    audioStartMs,
    audioEndMs,
    status: safeStatus,
    supersededBy: null,
    revision: options.nextRevision,
    updatedAt: options.nowMs,
  };
}

/**
 * Converts sanitized server-side `CloudSanitizedBlockMutation[]` into `BlockDelta[]`
 * compatible with `NotebookStore.applyBlockDeltas()` (which independently preserves `user_locked` blocks).
 */
export function convertCloudMutationsToBlockDeltas(
  lectureId: string,
  mutations: readonly CloudSanitizedBlockMutation[] | null | undefined,
  options: {
    existingBlocks: readonly NoteBlock[];
    protectedBlockIds?: ReadonlySet<string>;
    allowUserLocked?: boolean;
    nextRevision: number;
    nowMs: number;
    defaultAudioStartMs?: number;
    defaultAudioEndMs?: number;
    style?: NoteSummaryStyle;
    demoteDegenerateTables?: boolean;
  },
): BlockDelta[] {
  if (!Array.isArray(mutations) || mutations.length === 0) {
    return [];
  }

  const existingById = new Map<string, NoteBlock>();
  const blockedIds = new Set<string>(options.protectedBlockIds ?? []);
  for (const block of options.existingBlocks) {
    existingById.set(block.id, block);
    if (
      isScreenCaptureBlock(block) ||
      (!options.allowUserLocked && block.status === 'user_locked')
    ) {
      blockedIds.add(block.id);
    }
  }

  const defaults = {
    nextRevision: options.nextRevision,
    nowMs: options.nowMs,
    defaultAudioStartMs: options.defaultAudioStartMs ?? 0,
    defaultAudioEndMs: options.defaultAudioEndMs ?? options.defaultAudioStartMs ?? 0,
  };

  const expandNormalized = (baseBlock: NoteBlock): NoteBlock[] => {
    const normalized = normalizeOpContentToAtomicBlocks({
      type: baseBlock.type,
      contentMd: baseBlock.contentMd,
      codeLang: baseBlock.codeLang,
      calloutKind: baseBlock.calloutKind,
      style: options.style,
      demoteDegenerateTables: options.demoteDegenerateTables === true,
    });
    if (normalized.length === 0) return [];
    return normalized.map((part, idx) => ({
      ...baseBlock,
      id: idx === 0 ? baseBlock.id : `${baseBlock.id}_p${idx}`,
      sortKey: idx === 0 ? baseBlock.sortKey : '',
      type: part.type,
      contentMd: part.contentMd,
      codeLang: part.codeLang,
      calloutKind: part.calloutKind,
    }));
  };

  const pushOverflowInserts = (deltas: BlockDelta[], expanded: readonly NoteBlock[]): void => {
    let prevId = expanded[0]!.id;
    for (let i = 1; i < expanded.length; i += 1) {
      const part = expanded[i]!;
      deltas.push({
        type: 'insert',
        afterBlockId: prevId,
        block: part,
      });
      prevId = part.id;
    }
  };

  const deltas: BlockDelta[] = [];
  for (const mutation of mutations) {
    if (!mutation || typeof mutation !== 'object') continue;
    switch (mutation.type) {
      case 'insert': {
        if (
          !mutation.block ||
          !mutation.block.id ||
          blockedIds.has(mutation.block.id) ||
          isScreenCaptureBlock(mutation.block)
        ) {
          break;
        }
        const block = materializeNoteBlock(lectureId, mutation.block, undefined, defaults);
        if (!block) break;
        const expanded = expandNormalized(block);
        if (expanded.length === 0) break;
        deltas.push({
          type: 'insert',
          afterBlockId: typeof mutation.afterBlockId === 'string' ? mutation.afterBlockId : null,
          block: expanded[0]!,
        });
        pushOverflowInserts(deltas, expanded);
        break;
      }
      case 'update': {
        if (
          !mutation.block ||
          !mutation.block.id ||
          blockedIds.has(mutation.block.id) ||
          isScreenCaptureBlock(mutation.block)
        ) {
          break;
        }
        const existing = existingById.get(mutation.block.id);
        if (!existing || existing.status === 'retracted') break;
        const block = materializeNoteBlock(lectureId, mutation.block, existing, defaults);
        if (!block) break;
        const expanded = expandNormalized(block);
        if (expanded.length === 0) break;
        deltas.push({
          type: 'update',
          block: expanded[0]!,
        });
        pushOverflowInserts(deltas, expanded);
        break;
      }
      case 'retract': {
        if (typeof mutation.blockId !== 'string' || !mutation.blockId || blockedIds.has(mutation.blockId)) break;
        deltas.push({
          type: 'retract',
          blockId: mutation.blockId,
        });
        break;
      }
      case 'replace': {
        if (
          typeof mutation.retractedBlockId !== 'string' ||
          !mutation.retractedBlockId ||
          !mutation.replacement ||
          !mutation.replacement.id ||
          blockedIds.has(mutation.retractedBlockId) ||
          blockedIds.has(mutation.replacement.id) ||
          isScreenCaptureBlock(mutation.replacement)
        ) {
          break;
        }
        const existing = existingById.get(mutation.retractedBlockId);
        if (!existing || existing.status === 'retracted') break;
        const replacement = materializeNoteBlock(
          lectureId,
          mutation.replacement,
          existing,
          defaults,
        );
        if (!replacement) break;
        const expanded = expandNormalized(replacement);
        if (expanded.length === 0) break;
        deltas.push({
          type: 'replace',
          retractedBlockId: mutation.retractedBlockId,
          replacement: expanded[0]!,
        });
        pushOverflowInserts(deltas, expanded);
        break;
      }
    }
  }
  return deltas;
}

/**
 * Thin hosted synthesis bridge mapping `CloudSyncClient` (`/v1/health`, `/v1/models`,
 * `/v1/synthesis/:action`) cleanly into `BrowserLiveHostLink` deltas, Q&A turns, and health checks.
 */
export class HostedSynthesisBridge {
  readonly client: CloudSyncClient;
  private readonly clock: () => number;

  constructor(options: HostedSynthesisBridgeOptions) {
    this.client = options.client;
    this.clock = options.clock ?? (() => Date.now());
  }

  async testConnection(
    candidate: Pick<AppSettings, 'liveModel'>,
    signal?: AbortSignal,
  ): Promise<EndpointHealthResult> {
    const requestedModel = candidate.liveModel.trim() || DEFAULT_AI_MODEL;
    try {
      const [health, catalog] = await Promise.all([
        this.client.checkHealth(signal),
        this.client.listServerModels(signal),
      ]);
      const targetModel = candidate.liveModel.trim() || catalog.defaultFastModel || DEFAULT_AI_MODEL;
      if (!health.ok || catalog.serverModeAvailable === false) {
        return {
          ok: false,
          latencyMs: health.latencyMs,
          model: targetModel,
          error: CLOUD_SYNC_USER_MESSAGES.SERVICE_UNAVAILABLE,
        };
      }
      if (catalog.authenticated === false || !(await this.client.canAuthenticate())) {
        return {
          ok: false,
          latencyMs: health.latencyMs,
          model: targetModel,
          error: CLOUD_SYNC_USER_MESSAGES.AUTH_REQUIRED,
        };
      }
      if (catalog.models.length > 0 && !catalog.models.some((m) => m.id === targetModel)) {
        return {
          ok: false,
          latencyMs: health.latencyMs,
          model: targetModel,
          error: CLOUD_SYNC_USER_MESSAGES.MODEL_NOT_ALLOWED,
        };
      }
      return {
        ok: true,
        latencyMs: health.latencyMs,
        model: targetModel,
      };
    } catch (err) {
      if (err instanceof CloudSyncError) {
        return {
          ok: false,
          latencyMs: 0,
          model: requestedModel,
          error: err.userMessage,
        };
      }
      return {
        ok: false,
        latencyMs: 0,
        model: requestedModel,
        error: CLOUD_SYNC_USER_MESSAGES.NETWORK_UNAVAILABLE,
      };
    }
  }

  async synthesizeAudioChunk(
    input: HostedChunkSynthesisInput,
  ): Promise<HostedChunkSynthesisOutput> {
    const model = input.settings.liveModel.trim() || undefined;
    const { result, fallbackModelUsed } = await this.runWithModelSelfHeal(
      'chunk_synthesis',
      'fast',
      {
        lectureId: input.lectureId,
        model,
        audioWavBytes: input.wavBytes,
        transcriptHint: input.transcriptHint,
        courseGlossary: input.courseGlossary,
        preferences: input.preferences,
        existingBlocks: convertBlocksToCloudContext(input.existingBlocks, input.protectedBlockIds),
        ...(input.enableVisualCues === true ? { enableVisualCues: true } : {}),
        ...(input.stream === true ? { stream: true } : {}),
      },
      input.signal,
    );

    const deltas = convertCloudMutationsToBlockDeltas(input.lectureId, result.mutations, {
      existingBlocks: input.existingBlocks,
      protectedBlockIds: input.protectedBlockIds,
      nextRevision: input.nextRevision,
      nowMs: this.clock(),
      defaultAudioStartMs: input.startMs,
      defaultAudioEndMs: input.endMs,
      style: input.preferences?.summaryStyle,
      demoteDegenerateTables: true,
    });

    return {
      verbatimTranscript: typeof result.verbatimTranscript === 'string' ? result.verbatimTranscript : '',
      deltas,
      model: result.model || fallbackModelUsed || model || DEFAULT_AI_MODEL,
      skippedLockedBlockIds: Array.isArray(result.skippedLockedBlockIds)
        ? result.skippedLockedBlockIds
        : [],
      fallbackModelUsed,
      visualCues: Array.isArray(result.visualCues) ? result.visualCues : [],
    };
  }

  visualGrounding(
    input: HostedVisualGroundingInput,
    signal?: AbortSignal,
  ): Promise<CloudVisualGroundingResult> {
    const { signal: inputSignal, ...request } = input;
    return this.client.requestVisualGrounding(request, signal ?? inputSignal);
  }

  polishLecture(input: HostedPolishInput): Promise<HostedPolishOutput> {
    return this.runDocumentReview('polish', input);
  }

  rebuildLecture(input: HostedPolishInput): Promise<HostedPolishOutput> {
    return this.runDocumentReview('rebuild', input);
  }

  private async runDocumentReview(
    action: 'polish' | 'rebuild',
    input: HostedPolishInput,
  ): Promise<HostedPolishOutput> {
    const model = input.settings.consolidatorModel.trim() || undefined;
    const { result, fallbackModelUsed } = await this.runWithModelSelfHeal(
      action,
      'deep',
      {
        lectureId: input.lectureId,
        model,
        fullTranscript: input.fullTranscript,
        courseGlossary: input.courseGlossary,
        preferences: input.preferences,
        existingBlocks: convertBlocksToCloudContext(input.existingBlocks, input.protectedBlockIds),
      },
      input.signal,
    );

    const deltas = convertCloudMutationsToBlockDeltas(input.lectureId, result.mutations, {
      existingBlocks: input.existingBlocks,
      protectedBlockIds: input.protectedBlockIds,
      nextRevision: input.nextRevision,
      nowMs: this.clock(),
      style: input.preferences?.summaryStyle,
      demoteDegenerateTables: true,
    });

    const suggestedQuestions = sanitizeSuggestedQuestions(result.suggestedQuestions);

    return {
      deltas,
      model: result.model || fallbackModelUsed || model || DEFAULT_AI_MODEL,
      skippedLockedBlockIds: Array.isArray(result.skippedLockedBlockIds)
        ? result.skippedLockedBlockIds
        : [],
      fallbackModelUsed,
      ...(suggestedQuestions.length > 0 ? { suggestedQuestions } : {}),
    };
  }

  async askQuestion(input: HostedAskInput): Promise<HostedAskOutput> {
    const model = input.settings.consolidatorModel.trim() || undefined;
    if (input.signal?.aborted) {
      return {
        answerMd: '',
        citations: [],
        deltas: [],
        model: model || DEFAULT_AI_MODEL,
        skippedLockedBlockIds: [],
        fallbackModelUsed: null,
        aborted: true,
      };
    }
    const fullTranscript =
      input.recentTranscripts && input.recentTranscripts.length > 0
        ? input.recentTranscripts.join('\n')
        : undefined;
    let result: CloudSynthesisResult;
    let fallbackModelUsed: string | null;
    try {
      const resolved = await this.runWithModelSelfHeal(
        'ask',
        'deep',
        {
          lectureId: input.lectureId,
          model,
          question: input.question,
          ...(input.priorTurns && input.priorTurns.length > 0
            ? { priorTurns: input.priorTurns }
            : {}),
          fullTranscript,
          courseGlossary: input.courseGlossary,
          preferences: input.preferences,
          existingBlocks: convertBlocksToCloudContext(input.existingBlocks, input.protectedBlockIds),
        },
        input.signal,
      );
      result = resolved.result;
      fallbackModelUsed = resolved.fallbackModelUsed;
    } catch (err) {
      if (input.signal?.aborted) {
        return {
          answerMd: '',
          citations: [],
          deltas: [],
          model: model || DEFAULT_AI_MODEL,
          skippedLockedBlockIds: [],
          fallbackModelUsed: null,
          aborted: true,
        };
      }
      throw err;
    }

    if (input.signal?.aborted) {
      return {
        answerMd: typeof result.answerMd === 'string' ? result.answerMd.trim() : '',
        citations: [],
        deltas: [],
        model: result.model || fallbackModelUsed || model || DEFAULT_AI_MODEL,
        skippedLockedBlockIds: [],
        fallbackModelUsed,
        aborted: true,
      };
    }

    const deltas = convertCloudMutationsToBlockDeltas(input.lectureId, result.mutations, {
      existingBlocks: input.existingBlocks,
      protectedBlockIds: input.protectedBlockIds,
      allowUserLocked: input.allowUserLocked === true,
      nextRevision: input.nextRevision,
      nowMs: this.clock(),
      style: input.preferences?.summaryStyle,
      demoteDegenerateTables: true,
    });
    const citations: QaCitation[] = (Array.isArray(result.citations) ? result.citations : [])
      .filter((c): c is NonNullable<typeof c> => Boolean(c && typeof c === 'object' && typeof c.label === 'string'))
      .map((c) => ({
        label: c.label,
        blockId: c.blockId ?? null,
        audioStartMs: c.audioStartMs ?? null,
      }));

    return {
      answerMd: typeof result.answerMd === 'string' ? result.answerMd.trim() : '',
      citations,
      deltas,
      model: result.model || fallbackModelUsed || model || DEFAULT_AI_MODEL,
      skippedLockedBlockIds: Array.isArray(result.skippedLockedBlockIds)
        ? result.skippedLockedBlockIds
        : [],
      fallbackModelUsed,
    };
  }

  private async runWithModelSelfHeal(
    action: CloudSynthesisAction,
    slot: 'fast' | 'deep',
    request: CloudSynthesisRequest,
    signal?: AbortSignal,
  ): Promise<{ result: CloudSynthesisResult; fallbackModelUsed: string | null }> {
    try {
      const result = await this.client.runSynthesis(action, request, signal);
      return { result, fallbackModelUsed: null };
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      if (err instanceof CloudSyncError && err.reason === 'MODEL_NOT_ALLOWED') {
        const catalog = await this.client.listServerModels(signal);
        const fallbackModel =
          slot === 'fast' ? catalog.defaultFastModel : catalog.defaultDeepModel;
        if (fallbackModel && fallbackModel !== request.model) {
          const retried = await this.client.runSynthesis(
            action,
            { ...request, model: fallbackModel },
            signal,
          );
          return { result: retried, fallbackModelUsed: fallbackModel };
        }
      }
      throw err;
    }
  }
}
