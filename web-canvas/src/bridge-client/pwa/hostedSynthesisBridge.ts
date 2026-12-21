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

let hostedBlockIdSeq = 0;

function fnv1aHex32(seed: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function randomBlockIdSuffix(safeTs: number, seq: number): string {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(4);
    globalThis.crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i]!.toString(16).padStart(2, '0');
    }
    return hex;
  }
  return fnv1aHex32(`${safeTs}:${seq}`);
}

function mintHostedBlockId(nowMs: number, usedIds: Set<string>): string {
  const safeTs = Number.isFinite(nowMs) && nowMs >= 0 ? Math.floor(nowMs) : Date.now();
  let candidate = '';
  do {
    hostedBlockIdSeq = (hostedBlockIdSeq + 1) % 1_000_000_000;
    candidate = `blk_${safeTs}_${hostedBlockIdSeq}_${randomBlockIdSuffix(safeTs, hostedBlockIdSeq)}`;
  } while (usedIds.has(candidate));
  usedIds.add(candidate);
  return candidate;
}

function hasNonZeroTimestamp(block: Pick<NoteBlock, 'audioStartMs' | 'audioEndMs'> | undefined): boolean {
  return Boolean(block && (block.audioStartMs > 0 || block.audioEndMs > 0));
}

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

  const hasExistingTimestamp = hasNonZeroTimestamp(existing);
  const hasDefaultTimestamp = options.defaultAudioStartMs > 0 || options.defaultAudioEndMs > 0;
  const modelTimestampUnset =
    payload.audioStartMs === 0 &&
    payload.audioEndMs === 0 &&
    (hasExistingTimestamp || (!existing && hasDefaultTimestamp));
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
    mintUniqueIds?: boolean;
    idMap?: Map<string, string>;
  },
): BlockDelta[] {
  if (!Array.isArray(mutations) || mutations.length === 0) {
    return [];
  }

  const existingById = new Map<string, NoteBlock>();
  const blockedIds = new Set<string>(options.protectedBlockIds ?? []);
  const usedIds = new Set<string>(options.protectedBlockIds ?? []);
  for (const block of options.existingBlocks) {
    existingById.set(block.id, block);
    usedIds.add(block.id);
    if (
      isScreenCaptureBlock(block) ||
      (!options.allowUserLocked && block.status === 'user_locked')
    ) {
      blockedIds.add(block.id);
    }
  }

  // Pre-scan batch target IDs so inserts/replacements never collide with IDs retracted, updated,
  // or replaced elsewhere in the same batch (regardless of relative ordering), and locate the
  // first retracted block's non-zero timestamp as a fallback for unanchored polish/rebuild inserts.
  const retractedOrReplacedIds = new Set<string>();
  let firstRetractedTimestampBlock: NoteBlock | undefined;
  const maybeRecordRetractedTimestamp = (blockId: string): void => {
    if (firstRetractedTimestampBlock) return;
    const candidate = existingById.get(blockId);
    if (hasNonZeroTimestamp(candidate)) {
      firstRetractedTimestampBlock = candidate;
    }
  };
  for (const mutation of mutations) {
    if (!mutation || typeof mutation !== 'object') continue;
    if (mutation.type === 'retract' && typeof mutation.blockId === 'string' && mutation.blockId) {
      usedIds.add(mutation.blockId);
      if (!blockedIds.has(mutation.blockId)) {
        retractedOrReplacedIds.add(mutation.blockId);
        maybeRecordRetractedTimestamp(mutation.blockId);
      }
    } else if (
      mutation.type === 'replace' &&
      typeof mutation.retractedBlockId === 'string' &&
      mutation.retractedBlockId
    ) {
      usedIds.add(mutation.retractedBlockId);
      const canReplace =
        !blockedIds.has(mutation.retractedBlockId) &&
        Boolean(mutation.replacement?.id) &&
        !blockedIds.has(mutation.replacement.id) &&
        !isScreenCaptureBlock(mutation.replacement);
      const candidate = canReplace ? existingById.get(mutation.retractedBlockId) : undefined;
      if (candidate && candidate.status !== 'retracted') {
        retractedOrReplacedIds.add(mutation.retractedBlockId);
        maybeRecordRetractedTimestamp(mutation.retractedBlockId);
      }
    } else if (
      mutation.type === 'update' &&
      mutation.block &&
      typeof mutation.block.id === 'string' &&
      mutation.block.id
    ) {
      usedIds.add(mutation.block.id);
    }
  }

  const defaults = {
    nextRevision: options.nextRevision,
    nowMs: options.nowMs,
    defaultAudioStartMs: options.defaultAudioStartMs ?? 0,
    defaultAudioEndMs: options.defaultAudioEndMs ?? options.defaultAudioStartMs ?? 0,
  };
  const mintUniqueIds = options.mintUniqueIds === true;
  const idMap = options.idMap ?? new Map<string, string>();
  const chainTailByRawId = new Map<string, string>();
  const materializedById = new Map<string, NoteBlock>();

  const isUntouchedExistingId = (rawId: string): boolean => {
    const existing = existingById.get(rawId);
    return Boolean(
      existing && existing.status !== 'retracted' && !retractedOrReplacedIds.has(rawId),
    );
  };

  const allocateNewBlockId = (rawId: string): string => {
    const preserveExistingRef = isUntouchedExistingId(rawId);
    if (mintUniqueIds || usedIds.has(rawId)) {
      const minted = mintHostedBlockId(options.nowMs, usedIds);
      if (!preserveExistingRef) {
        idMap.set(rawId, minted);
      }
      return minted;
    }
    usedIds.add(rawId);
    return rawId;
  };

  const resolveAfterBlockId = (rawAfter: string | null | undefined): string | null => {
    if (typeof rawAfter !== 'string' || rawAfter.trim().length === 0) return null;
    return chainTailByRawId.get(rawAfter) ?? idMap.get(rawAfter) ?? rawAfter;
  };

  const resolveInsertDefaults = (
    payload: CloudSanitizedBlockPayload,
    resolvedAfterBlockId: string | null,
  ) => {
    if (
      defaults.defaultAudioStartMs === 0 &&
      defaults.defaultAudioEndMs === 0 &&
      payload.audioStartMs === 0 &&
      payload.audioEndMs === 0
    ) {
      const anchor = resolvedAfterBlockId
        ? (materializedById.get(resolvedAfterBlockId) ?? existingById.get(resolvedAfterBlockId))
        : undefined;
      if (hasNonZeroTimestamp(anchor)) {
        return {
          ...defaults,
          defaultAudioStartMs: anchor!.audioStartMs,
          defaultAudioEndMs: Math.max(anchor!.audioStartMs, anchor!.audioEndMs),
        };
      }
      if (firstRetractedTimestampBlock) {
        return {
          ...defaults,
          defaultAudioStartMs: firstRetractedTimestampBlock.audioStartMs,
          defaultAudioEndMs: Math.max(
            firstRetractedTimestampBlock.audioStartMs,
            firstRetractedTimestampBlock.audioEndMs,
          ),
        };
      }
    }
    return defaults;
  };

  const normalizeAndExpand = (
    baseBlock: NoteBlock,
    allocatePrimaryId: boolean,
  ): NoteBlock[] => {
    const normalized = normalizeOpContentToAtomicBlocks({
      type: baseBlock.type,
      contentMd: baseBlock.contentMd,
      codeLang: baseBlock.codeLang,
      calloutKind: baseBlock.calloutKind,
      style: options.style,
      demoteDegenerateTables: options.demoteDegenerateTables === true,
    });
    if (normalized.length === 0) return [];
    const primaryId = allocatePrimaryId ? allocateNewBlockId(baseBlock.id) : baseBlock.id;
    return normalized.map((part, idx) => {
      let partId = primaryId;
      if (idx > 0) {
        const candidate = `${primaryId}_p${idx}`;
        if (mintUniqueIds || usedIds.has(candidate)) {
          partId = mintHostedBlockId(options.nowMs, usedIds);
        } else {
          usedIds.add(candidate);
          partId = candidate;
        }
      }
      return {
        ...baseBlock,
        id: partId,
        sortKey: idx === 0 ? baseBlock.sortKey : '',
        type: part.type,
        contentMd: part.contentMd,
        codeLang: part.codeLang,
        calloutKind: part.calloutKind,
      };
    });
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

  const recordMaterialized = (expanded: readonly NoteBlock[]): void => {
    for (const part of expanded) {
      materializedById.set(part.id, part);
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
        const resolvedAfterBlockId = resolveAfterBlockId(mutation.afterBlockId);
        const insertDefaults = resolveInsertDefaults(mutation.block, resolvedAfterBlockId);
        const rawBlock = materializeNoteBlock(lectureId, mutation.block, undefined, insertDefaults);
        if (!rawBlock) break;
        const expanded = normalizeAndExpand(rawBlock, true);
        if (expanded.length === 0) break;
        deltas.push({
          type: 'insert',
          afterBlockId: resolvedAfterBlockId,
          block: expanded[0]!,
        });
        pushOverflowInserts(deltas, expanded);
        recordMaterialized(expanded);
        if (!isUntouchedExistingId(rawBlock.id)) {
          chainTailByRawId.set(rawBlock.id, expanded[expanded.length - 1]!.id);
        }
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
        const expanded = normalizeAndExpand(block, false);
        if (expanded.length === 0) break;
        deltas.push({
          type: 'update',
          block: expanded[0]!,
        });
        pushOverflowInserts(deltas, expanded);
        recordMaterialized(expanded);
        if (expanded.length > 1) {
          chainTailByRawId.set(existing.id, expanded[expanded.length - 1]!.id);
        }
        break;
      }
      case 'retract': {
        if (typeof mutation.blockId !== 'string' || !mutation.blockId || blockedIds.has(mutation.blockId)) break;
        usedIds.add(mutation.blockId);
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
        const rawReplacement = materializeNoteBlock(
          lectureId,
          mutation.replacement,
          existing,
          defaults,
        );
        if (!rawReplacement) break;
        const expanded = normalizeAndExpand(rawReplacement, true);
        if (expanded.length === 0) break;
        deltas.push({
          type: 'replace',
          retractedBlockId: mutation.retractedBlockId,
          replacement: expanded[0]!,
        });
        pushOverflowInserts(deltas, expanded);
        recordMaterialized(expanded);
        const tailId = expanded[expanded.length - 1]!.id;
        if (!isUntouchedExistingId(rawReplacement.id)) {
          chainTailByRawId.set(rawReplacement.id, tailId);
        }
        chainTailByRawId.set(mutation.retractedBlockId, tailId);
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

    const idMap = new Map<string, string>();
    const deltas = convertCloudMutationsToBlockDeltas(input.lectureId, result.mutations, {
      existingBlocks: input.existingBlocks,
      protectedBlockIds: input.protectedBlockIds,
      nextRevision: input.nextRevision,
      nowMs: this.clock(),
      defaultAudioStartMs: input.startMs,
      defaultAudioEndMs: input.endMs,
      style: input.preferences?.summaryStyle,
      demoteDegenerateTables: true,
      mintUniqueIds: true,
      idMap,
    });
    const visualCues: VisualCue[] = (Array.isArray(result.visualCues) ? result.visualCues : []).map(
      (cue) => {
        const alias = typeof cue.anchorBlockAlias === 'string' ? cue.anchorBlockAlias.trim() : '';
        const remapped = alias ? idMap.get(alias) : undefined;
        return remapped ? { ...cue, anchorBlockAlias: remapped } : cue;
      },
    );

    return {
      verbatimTranscript: typeof result.verbatimTranscript === 'string' ? result.verbatimTranscript : '',
      deltas,
      model: result.model || fallbackModelUsed || model || DEFAULT_AI_MODEL,
      skippedLockedBlockIds: Array.isArray(result.skippedLockedBlockIds)
        ? result.skippedLockedBlockIds
        : [],
      fallbackModelUsed,
      visualCues,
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
      mintUniqueIds: true,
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
    const abortedOutput = (): HostedAskOutput => ({
      answerMd: '',
      citations: [],
      deltas: [],
      model: model || DEFAULT_AI_MODEL,
      skippedLockedBlockIds: [],
      fallbackModelUsed: null,
      aborted: true,
    });
    if (input.signal?.aborted) {
      return abortedOutput();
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
        return abortedOutput();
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

    const idMap = new Map<string, string>();
    const deltas = convertCloudMutationsToBlockDeltas(input.lectureId, result.mutations, {
      existingBlocks: input.existingBlocks,
      protectedBlockIds: input.protectedBlockIds,
      allowUserLocked: input.allowUserLocked === true,
      nextRevision: input.nextRevision,
      nowMs: this.clock(),
      style: input.preferences?.summaryStyle,
      demoteDegenerateTables: true,
      mintUniqueIds: true,
      idMap,
    });
    const citations: QaCitation[] = (Array.isArray(result.citations) ? result.citations : [])
      .filter((c): c is NonNullable<typeof c> => Boolean(c && typeof c === 'object' && typeof c.label === 'string'))
      .map((c) => {
        const rawBlockId = typeof c.blockId === 'string' ? c.blockId : null;
        return {
          label: c.label,
          blockId: rawBlockId ? (idMap.get(rawBlockId) ?? rawBlockId) : null,
          audioStartMs: c.audioStartMs ?? null,
        };
      });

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
