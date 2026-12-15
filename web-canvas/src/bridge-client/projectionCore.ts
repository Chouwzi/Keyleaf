import {
  DEFAULT_STUDIO_PREFERENCES,
  type BlockDelta,
  type BlockType,
  type CaptionTelemetryPayload,
  type CaptureDeltaPatch,
  type CaptureProjection,
  type CaptureTelemetryPayload,
  type DocumentProjection,
  type HostDomain,
  type HostErrorCode,
  type HostToWebFrame,
  type IntentReply,
  type NoteBlock,
  type NotebookDeltaPatch,
  type PlaybackDeltaPatch,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
  type StatePatch,
  type TelemetryFrame,
  type TelemetryKind,
  type VaultDeltaPatch,
  type VaultProjection,
} from './hostLink';
import { persistPrivateNoteDeltas, persistPrivateNoteLineage } from '../shared/notePrivacy';
import { DEFAULT_CONSOLIDATOR_MODEL, DEFAULT_LIVE_MODEL } from './types';

export interface HostNotice {
  id: string;
  intentId?: string;
  kind: 'info' | 'success' | 'warning' | 'error';
  code?: HostErrorCode;
  message: string;
  createdAt: number;
}

export interface EditorProjectionSink {
  isComposingBlock(blockId: string): boolean;
  applyBlockDeltas(payload: {
    lectureId: string;
    revision: number;
    mutations: readonly BlockDelta[];
  }): void;
  onDocumentReset?(blocks: readonly NoteBlock[], revision: number, generation: number): void;
}

export interface EditorAttachmentHandle {
  notifyCompositionEnd(blockId?: string): void;
  detach(): void;
}

export interface ProjectionSnapshot {
  hydrated: boolean;
  generations: Readonly<Record<HostDomain, number>>;
  document: DocumentProjection;
  capture: CaptureProjection;
  playback: PlaybackProjection;
  vault: VaultProjection;
  notices: readonly HostNotice[];
}

export interface HandleFrameResult {
  accepted: boolean;
  appliedMutations?: readonly BlockDelta[];
  appliedRevision?: number;
  appliedLectureId?: string;
}

export type TelemetryListener = (frame: TelemetryFrame) => void;
export type TelemetryPayloadForKind<TKind extends TelemetryKind> = Extract<
  TelemetryFrame,
  { kind: TKind }
>['payload'];

interface DeferredDeltaEntry {
  lectureId: string;
  revision: number;
  blockedIds: string[];
  delta: BlockDelta;
}

interface PendingIntentEntry {
  resolve: (reply: IntentReply) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const MAX_NOTICES = 20;
const DEFAULT_INTENT_TIMEOUT_MS = 30_000;

export const INITIAL_DOCUMENT_PROJECTION: DocumentProjection = {
  courses: [],
  activeCourseId: null,
  lectures: [],
  activeLectureId: null,
  blocks: [],
  revision: 0,
  qaTurns: [],
  refinement: { lectureId: null, phase: 'idle', label: '', progress: 0 },
  searchQuery: '',
  searchHits: [],
};

export const INITIAL_CAPTURE_PROJECTION: CaptureProjection = {
  lectureId: null,
  captureState: 'IDLE',
  activeSourceId: 'mic_default',
  captureSources: [{ id: 'mic_default', label: 'Microphone', kind: 'mic' }],
  pendingChunks: 0,
  isSilenced: false,
  permissions: {
    microphoneGranted: true,
    notificationsGranted: true,
    batteryUnrestricted: true,
  },
  lastAbnormalTermination: null,
};

export const INITIAL_PLAYBACK_PROJECTION: PlaybackProjection = {
  lectureId: null,
  durationMs: 0,
  isPlaying: false,
  speed: 1.0,
  available: false,
};

export const INITIAL_VAULT_PROJECTION: VaultProjection = {
  theme: 'light',
  endpoint: {
    baseUrl: '',
    liveModel: DEFAULT_LIVE_MODEL,
    consolidatorModel: DEFAULT_CONSOLIDATOR_MODEL,
    cfAccessClientId: '',
  },
  hasApiKey: false,
  hasCfAccess: false,
  vaultStatus: 'ok',
  preferences: { ...DEFAULT_STUDIO_PREFERENCES },
  capabilities: {
    cloudSync: false,
    byokMode: true,
    assistantAvailable: false,
  },
};

function touchedBlockIds(delta: BlockDelta): string[] {
  switch (delta.type) {
    case 'insert':
    case 'update':
      return [delta.block.id];
    case 'retract':
      return [delta.blockId];
    case 'replace':
      return [delta.retractedBlockId, delta.replacement.id];
  }
}

function referencedBlockIds(delta: BlockDelta): string[] {
  switch (delta.type) {
    case 'insert':
      return delta.afterBlockId ? [delta.block.id, delta.afterBlockId] : [delta.block.id];
    case 'update':
      return [delta.block.id];
    case 'retract':
      return [delta.blockId];
    case 'replace':
      return [delta.retractedBlockId, delta.replacement.id];
  }
}

function filterProtectedDeltas(current: readonly NoteBlock[], deltas: readonly BlockDelta[]): BlockDelta[] {
  const lockedIds = new Set(current.filter((b) => b.status === 'user_locked').map((b) => b.id));
  const droppedIds = new Set<string>();
  const safe: BlockDelta[] = [];

  for (const delta of deltas) {
    switch (delta.type) {
      case 'insert':
        if (lockedIds.has(delta.block.id) || (delta.afterBlockId && droppedIds.has(delta.afterBlockId))) {
          droppedIds.add(delta.block.id);
          break;
        }
        if (delta.block.status === 'user_locked') lockedIds.add(delta.block.id);
        safe.push(delta);
        break;
      case 'update':
        if (droppedIds.has(delta.block.id)) break;
        if (lockedIds.has(delta.block.id) && delta.block.status !== 'user_locked') break;
        if (delta.block.status === 'user_locked') lockedIds.add(delta.block.id);
        safe.push(delta);
        break;
      case 'retract':
        if (!lockedIds.has(delta.blockId) && !droppedIds.has(delta.blockId)) safe.push(delta);
        break;
      case 'replace':
        if (
          lockedIds.has(delta.retractedBlockId) ||
          lockedIds.has(delta.replacement.id) ||
          droppedIds.has(delta.retractedBlockId)
        ) {
          droppedIds.add(delta.replacement.id);
          break;
        }
        if (delta.replacement.status === 'user_locked') lockedIds.add(delta.replacement.id);
        safe.push(delta);
        break;
    }
  }
  return safe;
}

function filterStaleOutOfOrderDeltas(
  deltas: readonly BlockDelta[],
  patchRevision: number,
  blockRevisions: ReadonlyMap<string, number>,
): BlockDelta[] {
  return deltas.filter((delta) =>
    touchedBlockIds(delta).every((id) => (blockRevisions.get(id) ?? -1) < patchRevision),
  );
}

function recordDeltaRevisions(
  deltas: readonly BlockDelta[],
  patchRevision: number,
  blockRevisions: Map<string, number>,
): void {
  for (const delta of deltas) {
    for (const id of touchedBlockIds(delta)) {
      if (patchRevision > (blockRevisions.get(id) ?? -1)) {
        blockRevisions.set(id, patchRevision);
      }
    }
  }
}

function applyBlockDeltas(current: readonly NoteBlock[], deltas: readonly BlockDelta[]): NoteBlock[] {
  const next = [...current];
  for (const delta of deltas) {
    switch (delta.type) {
      case 'insert': {
        if (next.some((b) => b.id === delta.block.id)) break;
        const idx = delta.afterBlockId ? next.findIndex((b) => b.id === delta.afterBlockId) : -1;
        if (idx >= 0) {
          next.splice(idx + 1, 0, delta.block);
        } else if (
          delta.afterBlockId == null &&
          next[0] &&
          delta.block.sortKey < next[0].sortKey
        ) {
          next.unshift(delta.block);
        } else if (next.length > 0 && delta.block.sortKey.length > 0) {
          const sortPos = next.findIndex(
            (b) => b.sortKey.length > 0 && delta.block.sortKey < b.sortKey,
          );
          if (sortPos >= 0) {
            next.splice(sortPos, 0, delta.block);
          } else {
            next.push(delta.block);
          }
        } else {
          next.push(delta.block);
        }
        break;
      }
      case 'update': {
        const idx = next.findIndex((b) => b.id === delta.block.id);
        if (idx >= 0) next[idx] = delta.block;
        else next.push(delta.block);
        break;
      }
      case 'retract': {
        const idx = next.findIndex((b) => b.id === delta.blockId);
        if (idx >= 0) next.splice(idx, 1);
        break;
      }
      case 'replace': {
        const idx = next.findIndex((b) => b.id === delta.retractedBlockId);
        if (idx >= 0) next.splice(idx, 1, delta.replacement);
        else next.push(delta.replacement);
        break;
      }
    }
  }
  return next.filter((b) => b.status !== 'retracted');
}

export interface ProjectionCoreOptions {
  clock?: () => number;
  defaultIntentTimeoutMs?: number;
}

export class ProjectionCore {
  private readonly clock: () => number;
  private readonly defaultIntentTimeoutMs: number;
  private snapshot: ProjectionSnapshot;
  private readonly coldListeners = new Set<() => void>();
  private readonly domainListeners: Record<HostDomain, Set<() => void>> = {
    notebook: new Set(),
    capture: new Set(),
    playback: new Set(),
    vault: new Set(),
  };
  private readonly telemetryListeners = new Set<TelemetryListener>();
  private readonly telemetryKindListeners: {
    capture: Set<(payload: CaptureTelemetryPayload) => void>;
    playback: Set<(payload: PlaybackTelemetryPayload) => void>;
    caption: Set<(payload: CaptionTelemetryPayload) => void>;
  } = {
    capture: new Set(),
    playback: new Set(),
    caption: new Set(),
  };
  private latestTelemetry: {
    capture: CaptureTelemetryPayload | null;
    playback: PlaybackTelemetryPayload | null;
    caption: CaptionTelemetryPayload | null;
  } = {
    capture: null,
    playback: null,
    caption: null,
  };

  private readonly pendingIntents = new Map<string, PendingIntentEntry>();
  private readonly appliedPatchRevisions = new Set<number>();
  private readonly blockRevisions = new Map<string, number>();
  private readonly deferredDeltas: DeferredDeltaEntry[] = [];
  private hydratedRevision = 0;
  private editorSink: EditorProjectionSink | null = null;
  private noticeSeq = 0;
  private disposed = false;

  constructor(options: ProjectionCoreOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.defaultIntentTimeoutMs = options.defaultIntentTimeoutMs ?? DEFAULT_INTENT_TIMEOUT_MS;
    this.snapshot = {
      hydrated: false,
      generations: { notebook: -1, capture: -1, playback: -1, vault: -1 },
      document: {
        ...INITIAL_DOCUMENT_PROJECTION,
        refinement: { ...INITIAL_DOCUMENT_PROJECTION.refinement },
      },
      capture: {
        ...INITIAL_CAPTURE_PROJECTION,
        captureSources: INITIAL_CAPTURE_PROJECTION.captureSources.map((s) => ({ ...s })),
        permissions: { ...INITIAL_CAPTURE_PROJECTION.permissions },
      },
      playback: { ...INITIAL_PLAYBACK_PROJECTION },
      vault: {
        ...INITIAL_VAULT_PROJECTION,
        endpoint: { ...INITIAL_VAULT_PROJECTION.endpoint },
        preferences: { ...INITIAL_VAULT_PROJECTION.preferences },
        capabilities: { ...INITIAL_VAULT_PROJECTION.capabilities },
      },
      notices: [],
    };
  }

  read = (): ProjectionSnapshot => this.snapshot;

  observe = (listener: () => void): (() => void) => {
    this.coldListeners.add(listener);
    return () => {
      this.coldListeners.delete(listener);
    };
  };

  observeDomain(domain: HostDomain, listener: () => void): () => void {
    this.domainListeners[domain].add(listener);
    return () => {
      this.domainListeners[domain].delete(listener);
    };
  }

  observeTelemetry(listener: TelemetryListener): () => void {
    this.telemetryListeners.add(listener);
    return () => {
      this.telemetryListeners.delete(listener);
    };
  }

  observeTelemetryKind<TKind extends TelemetryKind>(
    kind: TKind,
    listener: (payload: TelemetryPayloadForKind<TKind>) => void,
  ): () => void {
    const bucket = this.telemetryKindListeners[kind] as Set<(payload: TelemetryPayloadForKind<TKind>) => void>;
    bucket.add(listener);
    return () => {
      bucket.delete(listener);
    };
  }

  getLatestTelemetry<TKind extends TelemetryKind>(kind: TKind): TelemetryPayloadForKind<TKind> | null {
    return this.latestTelemetry[kind] as TelemetryPayloadForKind<TKind> | null;
  }

  attachEditor(sink: EditorProjectionSink): EditorAttachmentHandle {
    this.editorSink = sink;
    return {
      notifyCompositionEnd: (blockId?: string) => {
        if (this.editorSink === sink) {
          this.flushDeferredDeltas(blockId);
        }
      },
      detach: () => {
        if (this.editorSink === sink) {
          this.editorSink = null;
          this.flushDeferredDeltas();
        }
      },
    };
  }

  registerPendingIntent<TData = unknown>(
    intentId: string,
    timeoutMs: number = this.defaultIntentTimeoutMs,
  ): Promise<IntentReply<TData>> {
    if (this.disposed) {
      return Promise.resolve({
        frame: 'intent_res',
        intentId,
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          userMessage: 'Session closed before the request finished.',
        },
      });
    }
    const existing = this.pendingIntents.get(intentId);
    if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      this.pendingIntents.delete(intentId);
    }
    return new Promise<IntentReply<TData>>((resolve) => {
      const timer =
        timeoutMs > 0 && Number.isFinite(timeoutMs)
          ? setTimeout(() => {
              this.pendingIntents.delete(intentId);
              const timeoutReply: IntentReply<TData> = {
                frame: 'intent_res',
                intentId,
                ok: false,
                error: {
                  code: 'INTERNAL_ERROR',
                  userMessage: 'Request timed out. Please try again.',
                },
              };
              resolve(timeoutReply);
            }, timeoutMs)
          : null;
      this.pendingIntents.set(intentId, {
        resolve: resolve as (reply: IntentReply) => void,
        timer,
      });
    });
  }

  markBlockLocallyLocked(lectureId: string, blockId: string): void {
    const doc = this.snapshot.document;
    if (doc.activeLectureId !== lectureId) return;
    const target = doc.blocks.find((b) => b.id === blockId);
    if (!target || target.status === 'user_locked') return;
    this.commitColdUpdate('notebook', {
      document: {
        ...doc,
        blocks: doc.blocks.map((b) => (b.id === blockId ? { ...b, status: 'user_locked' } : b)),
      },
    });
  }

  applyOptimisticEditBlock(input: {
    lectureId: string;
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }): void {
    const doc = this.snapshot.document;
    if (doc.activeLectureId !== input.lectureId) return;
    if (!doc.blocks.some((b) => b.id === input.blockId)) return;
    this.commitColdUpdate('notebook', {
      document: {
        ...doc,
        blocks: doc.blocks.map((b) =>
          b.id === input.blockId
            ? {
                ...b,
                ...(input.type ? { type: input.type } : {}),
                contentMd: input.contentMd,
                ...(input.codeLang !== undefined ? { codeLang: input.codeLang ?? null } : {}),
                status: 'user_locked',
              }
            : b,
        ),
      },
    });
  }

  applyOptimisticSearchQuery(query: string): boolean {
    const doc = this.snapshot.document;
    const currentQuery = doc.searchQuery ?? '';
    if (query.trim().length === 0) {
      if (currentQuery.trim().length === 0 && (doc.searchHits?.length ?? 0) === 0) {
        return false;
      }
      this.commitColdUpdate('notebook', {
        document: {
          ...doc,
          searchQuery: '',
          searchHits: [],
        },
      });
      return true;
    }
    if (currentQuery !== query) {
      this.commitColdUpdate('notebook', {
        document: {
          ...doc,
          searchQuery: query,
        },
      });
    }
    return true;
  }

  applyOptimisticClearPlayback(): void {
    const prev = this.snapshot.playback;
    if (prev.lectureId === null && !prev.isPlaying) return;
    this.commitColdUpdate('playback', {
      playback: {
        ...prev,
        lectureId: null,
        isPlaying: false,
      },
    });
  }

  pushNotice(input: Omit<HostNotice, 'id' | 'createdAt'>): HostNotice {
    const notice: HostNotice = {
      ...input,
      id: `notice_${++this.noticeSeq}`,
      createdAt: this.clock(),
    };
    const nextNotices = [...this.snapshot.notices, notice].slice(-MAX_NOTICES);
    this.commitColdUpdate('notebook', { notices: nextNotices });
    return notice;
  }

  dismissNotice(id: string): void {
    if (!this.snapshot.notices.some((n) => n.id === id)) return;
    this.commitColdUpdate('notebook', {
      notices: this.snapshot.notices.filter((n) => n.id !== id),
    });
  }

  clearNotices(): void {
    if (this.snapshot.notices.length === 0) return;
    this.commitColdUpdate('notebook', { notices: [] });
  }

  handleFrame(frame: HostToWebFrame): HandleFrameResult {
    if (this.disposed) return { accepted: false };
    switch (frame.frame) {
      case 'telemetry':
        this.handleTelemetry(frame);
        return { accepted: true };
      case 'intent_res':
        this.handleIntentReply(frame);
        return { accepted: true };
      case 'state_patch':
        return this.handleStatePatch(frame);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [intentId, entry] of this.pendingIntents) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.resolve({
        frame: 'intent_res',
        intentId,
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          userMessage: 'Session closed before the request finished.',
        },
      });
    }
    this.pendingIntents.clear();
    this.deferredDeltas.length = 0;
    this.appliedPatchRevisions.clear();
    this.blockRevisions.clear();
    this.editorSink = null;
    this.coldListeners.clear();
    this.domainListeners.notebook.clear();
    this.domainListeners.capture.clear();
    this.domainListeners.playback.clear();
    this.domainListeners.vault.clear();
    this.telemetryListeners.clear();
    this.telemetryKindListeners.capture.clear();
    this.telemetryKindListeners.playback.clear();
    this.telemetryKindListeners.caption.clear();
  }

  private handleTelemetry(frame: TelemetryFrame): void {
    if (frame.kind === 'capture') {
      this.latestTelemetry.capture = frame.payload;
      for (const listener of this.telemetryKindListeners.capture) listener(frame.payload);
    } else if (frame.kind === 'playback') {
      this.latestTelemetry.playback = frame.payload;
      for (const listener of this.telemetryKindListeners.playback) listener(frame.payload);
    } else {
      this.latestTelemetry.caption = frame.payload;
      for (const listener of this.telemetryKindListeners.caption) listener(frame.payload);
    }
    for (const listener of this.telemetryListeners) listener(frame);
  }

  private handleIntentReply(reply: IntentReply): void {
    const pending = this.pendingIntents.get(reply.intentId);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingIntents.delete(reply.intentId);
      pending.resolve(reply);
    }
    if (!reply.ok) {
      this.pushNotice({
        intentId: reply.intentId,
        kind: 'error',
        code: reply.error.code,
        message: reply.error.userMessage,
      });
    }
  }

  private handleStatePatch(frame: StatePatch): HandleFrameResult {
    const currentGen = this.snapshot.generations[frame.domain];
    if (frame.generation < currentGen) return { accepted: false };

    const nextGenerations: Record<HostDomain, number> = {
      ...this.snapshot.generations,
      [frame.domain]: frame.generation,
    };

    switch (frame.domain) {
      case 'notebook':
        if (frame.kind === 'reset') {
          this.applyNotebookReset(frame.patch, nextGenerations, frame.generation);
          return { accepted: true };
        }
        return this.applyNotebookDelta(frame.patch, frame.revision, nextGenerations);
      case 'capture':
        if (frame.kind === 'reset') {
          this.commitColdUpdate('capture', {
            generations: nextGenerations,
            capture: frame.patch,
          });
        } else {
          this.applyCaptureDelta(frame.patch, nextGenerations);
        }
        return { accepted: true };
      case 'playback':
        if (frame.kind === 'reset') {
          this.commitColdUpdate('playback', {
            generations: nextGenerations,
            playback: frame.patch,
          });
        } else {
          this.applyPlaybackDelta(frame.patch, nextGenerations);
        }
        return { accepted: true };
      case 'vault':
        if (frame.kind === 'reset') {
          this.commitColdUpdate('vault', {
            generations: nextGenerations,
            vault: frame.patch,
          });
        } else {
          this.applyVaultDelta(frame.patch, nextGenerations);
        }
        return { accepted: true };
    }
  }

  private applyNotebookReset(
    patch: DocumentProjection,
    generations: Record<HostDomain, number>,
    generation: number,
  ): void {
    persistPrivateNoteLineage(patch.activeLectureId, patch.blocks);
    const activeBlocks = patch.blocks.filter((b) => b.status !== 'retracted');
    this.hydratedRevision = patch.revision;
    this.appliedPatchRevisions.clear();
    this.blockRevisions.clear();
    this.deferredDeltas.length = 0;
    for (const block of activeBlocks) {
      this.blockRevisions.set(block.id, block.revision);
    }
    const nextDoc: DocumentProjection = {
      ...patch,
      blocks: activeBlocks,
      searchQuery: patch.searchQuery ?? this.snapshot.document.searchQuery ?? '',
      searchHits: patch.searchHits ?? this.snapshot.document.searchHits ?? [],
    };
    this.commitColdUpdate('notebook', {
      hydrated: true,
      generations,
      document: nextDoc,
    });
    this.editorSink?.onDocumentReset?.(activeBlocks, patch.revision, generation);
  }

  private applyNotebookDelta(
    patch: NotebookDeltaPatch,
    frameRevision: number | undefined,
    generations: Record<HostDomain, number>,
  ): HandleFrameResult {
    const prevDoc = this.snapshot.document;
    let nextBlocks = prevDoc.blocks;
    let nextRevision = prevDoc.revision;
    let immediateMutations: BlockDelta[] = [];
    const targetLectureId = patch.lectureId ?? prevDoc.activeLectureId;
    const patchRevision = frameRevision ?? patch.revision ?? prevDoc.revision;

    if (patch.mutations && patch.mutations.length > 0) {
      if (targetLectureId === null) return { accepted: false };
      if (targetLectureId !== prevDoc.activeLectureId) {
        persistPrivateNoteDeltas(targetLectureId, patch.mutations);
        return { accepted: false };
      }
      if (patchRevision <= this.hydratedRevision || this.appliedPatchRevisions.has(patchRevision)) {
        return { accepted: false };
      }
      this.appliedPatchRevisions.add(patchRevision);

      const fresh =
        patchRevision < prevDoc.revision
          ? filterStaleOutOfOrderDeltas(patch.mutations, patchRevision, this.blockRevisions)
          : patch.mutations;
      const safe = filterProtectedDeltas(prevDoc.blocks, fresh);
      persistPrivateNoteDeltas(targetLectureId, safe);

      const deferredBlockOrigins = new Map<string, Set<string>>();
      for (const entry of this.deferredDeltas) {
        if (entry.lectureId !== targetLectureId) continue;
        for (const id of touchedBlockIds(entry.delta)) {
          let set = deferredBlockOrigins.get(id);
          if (!set) {
            set = new Set<string>();
            deferredBlockOrigins.set(id, set);
          }
          for (const blocked of entry.blockedIds) set.add(blocked);
        }
      }

      const ready: BlockDelta[] = [];
      for (const delta of safe) {
        const blockedSet = new Set<string>();
        if (this.editorSink) {
          for (const id of touchedBlockIds(delta)) {
            if (this.editorSink.isComposingBlock(id)) {
              blockedSet.add(id);
            }
          }
        }
        for (const refId of referencedBlockIds(delta)) {
          const upstream = deferredBlockOrigins.get(refId);
          if (upstream) {
            for (const blocked of upstream) blockedSet.add(blocked);
          }
        }
        if (blockedSet.size > 0) {
          const blockedIds = [...blockedSet];
          this.deferredDeltas.push({
            lectureId: targetLectureId,
            revision: patchRevision,
            blockedIds,
            delta,
          });
          for (const id of touchedBlockIds(delta)) {
            let set = deferredBlockOrigins.get(id);
            if (!set) {
              set = new Set<string>();
              deferredBlockOrigins.set(id, set);
            }
            for (const blocked of blockedIds) set.add(blocked);
          }
        } else {
          ready.push(delta);
        }
      }

      if (ready.length > 0) {
        recordDeltaRevisions(ready, patchRevision, this.blockRevisions);
        nextBlocks = applyBlockDeltas(prevDoc.blocks, ready);
        immediateMutations = ready;
      }
      nextRevision = Math.max(prevDoc.revision, patchRevision);
    }

    let nextSearchQuery = prevDoc.searchQuery;
    let nextSearchHits = prevDoc.searchHits;
    const hasSearchUpdate = patch.searchQuery !== undefined || patch.searchHits !== undefined;
    let searchAccepted = false;
    if (hasSearchUpdate) {
      const activeQuery = prevDoc.searchQuery ?? '';
      if (patch.searchQuery !== undefined) {
        if (patch.searchQuery.trim().length > 0 && patch.searchQuery === activeQuery) {
          nextSearchQuery = patch.searchQuery;
          if (patch.searchHits !== undefined) {
            nextSearchHits = patch.searchHits;
          }
          searchAccepted = true;
        }
      } else if (patch.searchHits !== undefined && activeQuery.trim().length > 0) {
        nextSearchHits = patch.searchHits;
        searchAccepted = true;
      }
    }

    const hasOtherPatchFields =
      (patch.mutations !== undefined && patch.mutations.length > 0) ||
      patch.courses !== undefined ||
      patch.activeCourseId !== undefined ||
      patch.lectures !== undefined ||
      patch.activeLectureId !== undefined ||
      patch.qaTurns !== undefined ||
      patch.refinement !== undefined;

    if (hasSearchUpdate && !searchAccepted && !hasOtherPatchFields) {
      return { accepted: false };
    }

    const nextDoc: DocumentProjection = {
      courses: patch.courses ?? prevDoc.courses,
      activeCourseId: patch.activeCourseId !== undefined ? patch.activeCourseId : prevDoc.activeCourseId,
      lectures: patch.lectures ?? prevDoc.lectures,
      activeLectureId:
        patch.activeLectureId !== undefined ? patch.activeLectureId : prevDoc.activeLectureId,
      blocks: nextBlocks,
      revision: nextRevision,
      qaTurns: patch.qaTurns ?? prevDoc.qaTurns,
      refinement: patch.refinement ?? prevDoc.refinement,
      searchQuery: nextSearchQuery,
      searchHits: nextSearchHits,
    };

    this.commitColdUpdate('notebook', {
      generations,
      document: nextDoc,
    });

    if (immediateMutations.length > 0 && targetLectureId) {
      this.editorSink?.applyBlockDeltas({
        lectureId: targetLectureId,
        revision: patchRevision,
        mutations: immediateMutations,
      });
    }

    return {
      accepted: true,
      appliedMutations: immediateMutations,
      appliedRevision: patchRevision,
      appliedLectureId: targetLectureId ?? undefined,
    };
  }

  private flushDeferredDeltas(completedBlockId?: string): void {
    if (this.deferredDeltas.length === 0) return;
    const activeLectureId = this.snapshot.document.activeLectureId;
    const remaining: DeferredDeltaEntry[] = [];
    const readyEntries: DeferredDeltaEntry[] = [];
    const stillPendingOrigins = new Map<string, Set<string>>();

    for (const entry of this.deferredDeltas) {
      if (entry.lectureId !== activeLectureId) continue;
      const stillBlockedSet = new Set<string>();
      for (const id of entry.blockedIds) {
        if (completedBlockId !== undefined && id === completedBlockId) continue;
        if (this.editorSink && this.editorSink.isComposingBlock(id)) {
          stillBlockedSet.add(id);
        }
      }
      for (const refId of referencedBlockIds(entry.delta)) {
        const upstream = stillPendingOrigins.get(refId);
        if (upstream) {
          for (const blocked of upstream) stillBlockedSet.add(blocked);
        }
      }
      if (stillBlockedSet.size > 0) {
        const stillBlocked = [...stillBlockedSet];
        remaining.push({ ...entry, blockedIds: stillBlocked });
        for (const id of touchedBlockIds(entry.delta)) {
          let set = stillPendingOrigins.get(id);
          if (!set) {
            set = new Set<string>();
            stillPendingOrigins.set(id, set);
          }
          for (const blocked of stillBlocked) set.add(blocked);
        }
      } else {
        readyEntries.push(entry);
      }
    }

    this.deferredDeltas.length = 0;
    this.deferredDeltas.push(...remaining);
    if (readyEntries.length === 0 || !activeLectureId) return;

    const candidateDeltas = readyEntries.map((e) => e.delta);
    const safe = filterProtectedDeltas(this.snapshot.document.blocks, candidateDeltas);
    if (safe.length === 0) return;

    const maxRev = readyEntries.reduce((acc, e) => Math.max(acc, e.revision), this.snapshot.document.revision);
    persistPrivateNoteDeltas(activeLectureId, safe);
    recordDeltaRevisions(safe, maxRev, this.blockRevisions);
    const nextBlocks = applyBlockDeltas(this.snapshot.document.blocks, safe);
    this.commitColdUpdate('notebook', {
      document: {
        ...this.snapshot.document,
        blocks: nextBlocks,
        revision: Math.max(this.snapshot.document.revision, maxRev),
      },
    });
    this.editorSink?.applyBlockDeltas({
      lectureId: activeLectureId,
      revision: maxRev,
      mutations: safe,
    });
  }

  private applyCaptureDelta(patch: CaptureDeltaPatch, generations: Record<HostDomain, number>): void {
    const prev = this.snapshot.capture;
    this.commitColdUpdate('capture', {
      generations,
      capture: {
        lectureId: patch.lectureId !== undefined ? patch.lectureId : prev.lectureId,
        captureState: patch.captureState ?? prev.captureState,
        activeSourceId: patch.activeSourceId ?? prev.activeSourceId,
        captureSources: patch.captureSources ?? prev.captureSources,
        pendingChunks: patch.pendingChunks ?? prev.pendingChunks,
        isSilenced: patch.isSilenced ?? prev.isSilenced,
        permissions: patch.permissions ?? prev.permissions,
        lastAbnormalTermination:
          patch.lastAbnormalTermination !== undefined
            ? patch.lastAbnormalTermination
            : prev.lastAbnormalTermination,
      },
    });
  }

  private applyPlaybackDelta(patch: PlaybackDeltaPatch, generations: Record<HostDomain, number>): void {
    const prev = this.snapshot.playback;
    this.commitColdUpdate('playback', {
      generations,
      playback: {
        lectureId: patch.lectureId !== undefined ? patch.lectureId : prev.lectureId,
        durationMs: patch.durationMs ?? prev.durationMs,
        isPlaying: patch.isPlaying ?? prev.isPlaying,
        speed: patch.speed ?? prev.speed,
        available: patch.available ?? prev.available,
      },
    });
  }

  private applyVaultDelta(patch: VaultDeltaPatch, generations: Record<HostDomain, number>): void {
    const prev = this.snapshot.vault;
    this.commitColdUpdate('vault', {
      generations,
      vault: {
        theme: patch.theme ?? prev.theme,
        endpoint: patch.endpoint ?? prev.endpoint,
        hasApiKey: patch.hasApiKey ?? prev.hasApiKey,
        hasCfAccess: patch.hasCfAccess ?? prev.hasCfAccess,
        vaultStatus: patch.vaultStatus ?? prev.vaultStatus,
        preferences: patch.preferences ?? prev.preferences,
        capabilities: patch.capabilities ?? prev.capabilities,
      },
    });
  }

  private commitColdUpdate(domain: HostDomain, partial: Partial<ProjectionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...partial };
    for (const listener of this.domainListeners[domain]) listener();
    for (const listener of this.coldListeners) listener();
  }
}
