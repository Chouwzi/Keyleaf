import {
  CloudSyncClient,
  CloudSyncError,
  type CloudSyncOpInput,
  type CloudSyncOpPayload,
  type CloudSyncOpRecord,
} from './cloudSyncClient';

export type CloudSyncStatus = 'local' | 'syncing' | 'synced' | 'offline' | 'error';

export interface CloudSyncStatusSnapshot {
  status: CloudSyncStatus;
  pendingCount: number;
  lastSyncedAt: number | null;
  lastError: string | null;
}

export interface CloudSyncStoreBridge {
  applyRemoteSyncOps(ops: readonly CloudSyncOpRecord[]): {
    changed: boolean;
    preferencesChanged: boolean;
  };
  applyRebalanceKeyMap(lectureId: string, keyMap: Readonly<Record<string, string>>): boolean;
  exportBootstrapSyncOps(): CloudSyncOpInput[];
  onRemoteStateApplied(result: { changed: boolean; preferencesChanged: boolean }): void;
}

export interface CloudSyncCoordinatorOptions {
  client: CloudSyncClient;
  storeBridge: CloudSyncStoreBridge;
  getUserScopeKey?: () => string | null;
  storage?: Storage | null;
  debounceMs?: number;
  clock?: () => number;
  onAuthUnauthorized?: () => void;
}

const SYNC_STATE_PREFIX = 'keyleaf:cloud_sync_state:v1:';
const MAX_PENDING_OPS = 2_000;
const MAX_ACKNOWLEDGED_OP_IDS = 2_000;
const MAX_DEFERRED_REMOTE_ENTITIES = 2_000;
const MAX_DEFERRED_OPS_PER_ENTITY = 64;
const PUSH_BATCH_SIZE = 100;
const MAX_KEEPALIVE_BODY_BYTES = 48 * 1024;
const MAX_KEEPALIVE_SINGLE_OP_BODY_BYTES = 60 * 1024;
const PULL_PAGE_LIMIT = 500;
const MAX_PULL_PAGES_PER_SYNC = 100;

const UTF8_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

const BYPASS_PENDING_DEFERRAL_OP_KINDS: ReadonlySet<CloudSyncOpRecord['opKind']> = new Set([
  'rebalance_lecture_keys',
  'delete_course',
  'delete_lecture',
]);

const CONTENT_BEARING_BLOCK_OP_KINDS: ReadonlySet<CloudSyncOpRecord['opKind']> = new Set([
  'insert_block',
  'update_block',
  'user_edit_block',
  'replace_block',
]);

const VALID_PENDING_OP_KINDS: ReadonlySet<string> = new Set([
  'upsert_course',
  'delete_course',
  'upsert_lecture',
  'delete_lecture',
  'insert_block',
  'update_block',
  'retract_block',
  'replace_block',
  'delete_block',
  'user_edit_block',
  'unlock_block',
  'update_preferences',
]);

interface PersistedCloudSyncState {
  lastServerSeq: number;
  pendingOps: CloudSyncOpInput[];
  blockRevisions: Record<string, number>;
  bootstrapped: boolean;
  acknowledgedClientOpIds?: string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createBlockRevisionsMap(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

function isValidPersistedOpInput(value: unknown): value is CloudSyncOpInput {
  if (!isPlainRecord(value)) return false;
  if (typeof value.clientOpId !== 'string' || value.clientOpId.length === 0) return false;
  if (typeof value.entityId !== 'string' || value.entityId.length === 0) return false;
  if (typeof value.opKind !== 'string' || !VALID_PENDING_OP_KINDS.has(value.opKind)) return false;
  if (value.lectureId !== undefined && typeof value.lectureId !== 'string') return false;
  if (!isPlainRecord(value.payload)) return false;
  return true;
}

function pendingEntityKey(lectureId: string | undefined, entityId: string): string {
  return `${lectureId ?? ''}::${entityId}`;
}

function collectOpEntityKeys(op: {
  lectureId?: string;
  entityId: string;
  payload?: CloudSyncOpPayload | null;
}): string[] {
  const keys = [pendingEntityKey(op.lectureId, op.entityId)];
  const repId = op?.payload?.replacement?.id;
  if (typeof repId === 'string' && repId.length > 0 && repId !== op.entityId) {
    keys.push(pendingEntityKey(op.lectureId, repId));
  }
  return keys;
}

function isFieldPartialLocalOp(op: CloudSyncOpInput): boolean {
  return op.opKind === 'unlock_block';
}

function adjustContentOpForLaterUnlock(
  entry: CloudSyncOpRecord,
  unlockedEntityId: string,
  unlockServerSeq: number | null,
): CloudSyncOpRecord {
  if (unlockServerSeq === null || entry.serverSeq >= unlockServerSeq) {
    return entry;
  }
  if (entry.opKind === 'user_edit_block') {
    return {
      ...entry,
      opKind: 'update_block',
      payload: { ...entry.payload, status: 'stable' },
    };
  }
  if (entry.opKind === 'update_block' || entry.opKind === 'insert_block') {
    return {
      ...entry,
      payload: { ...entry.payload, status: 'stable' },
    };
  }
  if (entry.opKind === 'replace_block' && entry.payload?.replacement?.id === unlockedEntityId) {
    return {
      ...entry,
      payload: {
        ...entry.payload,
        replacement: { ...entry.payload.replacement, status: 'stable' },
      },
    };
  }
  return entry;
}

function synthesizeReplacementInsertOp(entry: CloudSyncOpRecord): CloudSyncOpRecord | null {
  if (entry.opKind !== 'replace_block') return null;
  const rep = entry.payload?.replacement;
  if (!rep || typeof rep.id !== 'string' || rep.id.length === 0 || rep.id === entry.entityId) {
    return null;
  }
  const insertPayload: CloudSyncOpPayload = {
    ...(typeof rep.sortKey === 'string' ? { sortKey: rep.sortKey } : {}),
    ...(rep.type !== undefined ? { type: rep.type } : {}),
    ...(typeof rep.contentMd === 'string' ? { contentMd: rep.contentMd } : {}),
    ...(rep.codeLang !== undefined ? { codeLang: rep.codeLang } : {}),
    ...(rep.calloutKind !== undefined ? { calloutKind: rep.calloutKind } : {}),
    ...(typeof rep.audioStartMs === 'number' ? { audioStartMs: rep.audioStartMs } : {}),
    ...(typeof rep.audioEndMs === 'number' ? { audioEndMs: rep.audioEndMs } : {}),
    status: rep.status ?? 'stable',
    updatedAt: entry.createdAt,
  };
  return {
    serverSeq: entry.serverSeq,
    userId: entry.userId,
    clientOpId: entry.clientOpId,
    lectureId: entry.lectureId,
    entityType: 'note_block',
    entityId: rep.id,
    opKind: 'insert_block',
    actor: entry.actor,
    baseRevision: 0,
    resultingRevision: entry.resultingRevision ?? 1,
    rebalanceEpoch: entry.rebalanceEpoch,
    payload: insertPayload,
    createdAt: entry.createdAt,
  };
}

function synthesizeReplacedRetractOp(entry: CloudSyncOpRecord): CloudSyncOpRecord {
  return {
    serverSeq: entry.serverSeq,
    userId: entry.userId,
    clientOpId: entry.clientOpId,
    lectureId: entry.lectureId,
    entityType: 'note_block',
    entityId: entry.entityId,
    opKind: 'retract_block',
    actor: entry.actor,
    baseRevision: entry.baseRevision,
    resultingRevision: entry.resultingRevision,
    rebalanceEpoch: entry.rebalanceEpoch,
    payload: {},
    createdAt: entry.createdAt,
  };
}

function measureUtf8Bytes(text: string): number {
  if (UTF8_ENCODER) {
    return UTF8_ENCODER.encode(text).byteLength;
  }
  return text.length * 3;
}

function selectKeepaliveBatch(ops: readonly CloudSyncOpInput[]): CloudSyncOpInput[] {
  const batch: CloudSyncOpInput[] = [];
  const limit = Math.min(ops.length, PUSH_BATCH_SIZE);
  // Wrapper overhead for `{"ops":[]}` is 10 bytes.
  let totalBytes = 10;
  for (let i = 0; i < limit; i += 1) {
    const op = ops[i]!;
    const serialized = JSON.stringify({ ...op, lectureId: op.lectureId ?? '' });
    const opBytes = measureUtf8Bytes(serialized) + (batch.length > 0 ? 1 : 0);
    if (batch.length === 0) {
      if (totalBytes + opBytes > MAX_KEEPALIVE_SINGLE_OP_BODY_BYTES) {
        return [];
      }
      batch.push(op);
      totalBytes += opBytes;
      if (totalBytes >= MAX_KEEPALIVE_BODY_BYTES) {
        break;
      }
      continue;
    }
    if (totalBytes + opBytes > MAX_KEEPALIVE_BODY_BYTES) {
      break;
    }
    batch.push(op);
    totalBytes += opBytes;
  }
  return batch;
}

function dualFnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function sanitizeScopeKey(baseUrl: string, rawUserKey: string): string {
  const urlHash = dualFnv1aHex(baseUrl);
  const normalizedUser = rawUserKey.length > 0 ? rawUserKey : 'default';
  const cleanedUser = normalizedUser.replace(/[^A-Za-z0-9._-]/g, '_');
  const needsHashSuffix = cleanedUser !== normalizedUser || cleanedUser.length > 64;
  const userPart = needsHashSuffix
    ? `${cleanedUser.slice(0, 48) || 'user'}_${dualFnv1aHex(normalizedUser)}`
    : cleanedUser;
  return `${urlHash}_${userPart}`;
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Restricted storage environment
  }
  return null;
}

/**
 * Coordinates durable offline-first Op-Log sync between `NotebookStore` and
 * Keyleaf Cloud Backbone (`/v1/sync/ops` + `/v1/sync/rebalance`), while gracefully
 * tolerating offline networks and Free-tier `503 STORAGE_UNAVAILABLE` on audio routes.
 */
export class CloudSyncCoordinator {
  private readonly client: CloudSyncClient;
  private readonly storeBridge: CloudSyncStoreBridge;
  private readonly getUserScopeKey: () => string | null;
  private readonly hasCustomUserScope: boolean;
  private readonly storage: Storage | null;
  private readonly debounceMs: number;
  private readonly clock: () => number;
  private readonly onAuthUnauthorized?: () => void;

  private sessionGen = 0;
  private activeScopeKey: string | null = null;
  private lastServerSeq = 0;
  private pendingOps: CloudSyncOpInput[] = [];
  private blockRevisions: Record<string, number> = createBlockRevisionsMap();
  private bootstrapped = false;
  private acknowledgedClientOpIds = new Set<string>();
  private deferredRemoteOpsByEntity = new Map<string, Map<number, CloudSyncOpRecord>>();
  private evictedDeferredMinSeq: number | null = null;
  private localAppliedSeqByEntity = new Map<string, number>();

  private status: CloudSyncStatus = 'local';
  private lastSyncedAt: number | null = null;
  private lastError: string | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private syncInFlight: Promise<void> | null = null;
  private syncQueuedAgain = false;
  private inFlightBatchCount = 0;
  private disposed = false;

  private readonly listeners = new Set<() => void>();

  constructor(options: CloudSyncCoordinatorOptions) {
    this.client = options.client;
    this.storeBridge = options.storeBridge;
    this.hasCustomUserScope = options.getUserScopeKey !== undefined;
    this.getUserScopeKey = options.getUserScopeKey ?? (() => 'default');
    this.storage = options.storage === undefined ? getDefaultStorage() : options.storage;
    this.debounceMs = options.debounceMs ?? 400;
    this.clock = options.clock ?? (() => Date.now());
    this.onAuthUnauthorized = options.onAuthUnauthorized;
  }

  getStatusSnapshot(): CloudSyncStatusSnapshot {
    return {
      status: this.status,
      pendingCount: this.pendingOps.length,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getKnownBlockRevision(blockId: string): number | null {
    const rev = Object.hasOwn(this.blockRevisions, blockId)
      ? this.blockRevisions[blockId]
      : undefined;
    return typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 0 ? rev : null;
  }

  onAuthChanged(authenticated: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!authenticated) {
      const prevScopeKey = this.activeScopeKey;
      const fallbackRawKey = this.hasCustomUserScope ? this.getUserScopeKey() : null;
      const scopeToPurge =
        prevScopeKey ??
        (fallbackRawKey ? sanitizeScopeKey(this.client.baseUrl, fallbackRawKey) : null);
      this.sessionGen += 1;
      this.clearFlushTimer();
      this.syncInFlight = null;
      this.syncQueuedAgain = false;
      this.activeScopeKey = null;
      this.lastServerSeq = 0;
      this.pendingOps = [];
      this.inFlightBatchCount = 0;
      this.blockRevisions = createBlockRevisionsMap();
      this.bootstrapped = false;
      this.acknowledgedClientOpIds.clear();
      this.deferredRemoteOpsByEntity.clear();
      this.evictedDeferredMinSeq = null;
      this.localAppliedSeqByEntity.clear();
      this.lastSyncedAt = null;
      this.lastError = null;
      if (this.storage && scopeToPurge) {
        try {
          this.storage.removeItem(`${SYNC_STATE_PREFIX}${scopeToPurge}`);
        } catch {
          // Ignore storage access errors
        }
      }
      this.setStatus('local');
      return Promise.resolve();
    }
    const nextScope = this.resolveCurrentScopeKey();
    if (this.activeScopeKey !== nextScope) {
      this.sessionGen += 1;
      this.clearFlushTimer();
      this.syncInFlight = null;
      this.syncQueuedAgain = false;
      this.inFlightBatchCount = 0;
    }
    this.ensureScopeLoaded();
    return this.syncNow();
  }

  /**
   * Best-effort keepalive flush invoked on `pagehide` or `visibilitychange: hidden`
   * so queued edits survive tab close/refresh without waiting for the debounce timer.
   */
  flushKeepalive(): void {
    if (this.disposed) return;
    this.ensureScopeLoaded();
    if (this.pendingOps.length === 0 || !this.client.hasAuthConfigured()) return;
    const batch = selectKeepaliveBatch(this.pendingOps);
    if (batch.length === 0) return;
    this.clearFlushTimer();
    const runGen = this.sessionGen;
    const scopeAtStart = this.activeScopeKey;
    const batchById = new Map(batch.map((op) => [op.clientOpId, op]));
    void this.client
      .pushOps(batch, { keepalive: true })
      .then((pushRes) => {
        if (this.disposed || this.sessionGen !== runGen || this.activeScopeKey !== scopeAtStart) {
          return;
        }
        const acked = new Set<string>();
        const unblockedKeys = new Set<string>();
        for (const res of pushRes.results) {
          if (res.outcome !== 'APPLIED' && res.outcome !== 'DUPLICATE') continue;
          acked.add(res.clientOpId);
          this.recordAcknowledgedClientOpId(res.clientOpId);
          const matchedOp = batchById.get(res.clientOpId);
          if (matchedOp) {
            this.recordBlockRevision(matchedOp.entityId, res.revision, false);
            if (
              res.outcome === 'APPLIED' &&
              res.serverSeq !== null &&
              !isFieldPartialLocalOp(matchedOp)
            ) {
              this.recordLocalAppliedSeq(matchedOp, res.serverSeq);
            }
            for (const key of collectOpEntityKeys(matchedOp)) {
              const pruned = this.pruneDeferredRemoteOpsForKey(
                key,
                matchedOp,
                res.outcome,
                res.serverSeq,
              );
              if (pruned.hasRemaining) {
                unblockedKeys.add(key);
              }
              for (const extraKey of pruned.extraConvergenceKeys) {
                unblockedKeys.add(extraKey);
              }
            }
          }
        }
        if (acked.size > 0) {
          if (this.inFlightBatchCount > 0) {
            let removedFromInFlight = 0;
            const inFlightLimit = Math.min(this.inFlightBatchCount, this.pendingOps.length);
            for (let i = 0; i < inFlightLimit; i += 1) {
              if (acked.has(this.pendingOps[i]!.clientOpId)) {
                removedFromInFlight += 1;
              }
            }
            this.inFlightBatchCount = Math.max(0, this.inFlightBatchCount - removedFromInFlight);
          }
          this.pendingOps = this.pendingOps.filter((op) => !acked.has(op.clientOpId));
          if (unblockedKeys.size > 0) {
            this.replayDeferredRemoteOpsForKeys(unblockedKeys);
          }
          this.persistState();
          this.emitChange();
        }
      })
      .catch(() => undefined);
  }

  enqueueOp(op: CloudSyncOpInput, immediate = false): void {
    this.enqueueOps([op], immediate);
  }

  enqueueOps(ops: readonly CloudSyncOpInput[], immediate = false): void {
    if (this.disposed || ops.length === 0) return;
    if (!this.client.hasAuthConfigured()) return;
    this.ensureScopeLoaded();

    const existingIds = new Set(this.pendingOps.map((item) => item.clientOpId));
    let added = false;
    for (const rawOp of ops) {
      if (existingIds.has(rawOp.clientOpId)) continue;
      existingIds.add(rawOp.clientOpId);
      const op: CloudSyncOpInput = {
        ...rawOp,
        lectureId: rawOp.lectureId ?? '',
      };

      // Coalesce consecutive pending writes targeting the same entity so rapid edits
      // collapse cleanly and never hit same-batch REVISION_MISMATCH conflicts.
      // Never mutate slots [0..inFlightBatchCount-1] that are already in flight in pushOps.
      let coalesced = false;
      for (let i = this.pendingOps.length - 1; i >= 0; i -= 1) {
        const prev = this.pendingOps[i]!;
        if (prev.entityId !== op.entityId || prev.lectureId !== op.lectureId) continue;

        if (i < this.inFlightBatchCount) {
          if (op.baseRevision !== undefined && op.baseRevision !== null) {
            op.baseRevision = null;
          }
          break;
        }

        if (
          op.opKind === 'user_edit_block' &&
          (prev.opKind === 'user_edit_block' || prev.opKind === 'insert_block')
        ) {
          this.pendingOps[i] = {
            ...prev,
            clientOpId: op.clientOpId,
            actor: 'user',
            payload: {
              ...prev.payload,
              ...op.payload,
              status: 'user_locked',
            },
          };
          coalesced = true;
          added = true;
        } else if (
          (op.opKind === 'upsert_course' && prev.opKind === 'upsert_course') ||
          (op.opKind === 'upsert_lecture' && prev.opKind === 'upsert_lecture') ||
          (op.opKind === 'update_preferences' && prev.opKind === 'update_preferences')
        ) {
          this.pendingOps[i] = {
            ...prev,
            clientOpId: op.clientOpId,
            payload: { ...prev.payload, ...op.payload },
          };
          coalesced = true;
          added = true;
        } else if (op.baseRevision !== undefined && op.baseRevision !== null) {
          // A prior pending op for this same entity will bump its server revision first;
          // omit stale baseRevision so this follow-up op applies sequentially in the same batch.
          op.baseRevision = null;
        }
        break;
      }

      if (!coalesced) {
        this.pendingOps.push(op);
        added = true;
      }
    }
    if (!added) return;

    if (this.pendingOps.length > MAX_PENDING_OPS) {
      const excess = this.pendingOps.length - MAX_PENDING_OPS;
      if (this.inFlightBatchCount > 0) {
        const dropCount = Math.min(excess, this.pendingOps.length - this.inFlightBatchCount);
        if (dropCount > 0) {
          this.pendingOps.splice(this.inFlightBatchCount, dropCount);
        }
      } else {
        this.pendingOps = this.pendingOps.slice(excess);
      }
    }
    this.persistState();
    this.emitChange();

    if (immediate) {
      this.clearFlushTimer();
      void this.syncNow();
    } else {
      this.scheduleDebouncedFlush();
    }
  }

  async syncNow(): Promise<void> {
    if (this.disposed) return;
    const preAuthGen = this.sessionGen;
    if (!(await this.client.canAuthenticate())) {
      if (this.disposed || this.sessionGen !== preAuthGen) return;
      this.setStatus('local');
      return;
    }
    if (this.disposed || this.sessionGen !== preAuthGen) return;
    this.ensureScopeLoaded();
    if (this.syncInFlight) {
      this.syncQueuedAgain = true;
      return this.syncInFlight;
    }

    this.clearFlushTimer();
    const runGen = this.sessionGen;
    const scopeAtStart = this.activeScopeKey;
    const isStaleRun = () =>
      this.disposed || this.sessionGen !== runGen || this.activeScopeKey !== scopeAtStart;

    let currentPromise: Promise<void> | null = null;
    let settled = false;

    const run = (async () => {
      this.lastError = null;
      this.setStatus('syncing');
      try {
        // 1. Pull remote ops first so local state converges before pushing.
        const pulledCount = await this.pullAllRemoteOps(runGen, scopeAtStart);
        if (isStaleRun()) return;

        // 2. First-login bootstrap: if remote has zero history and we haven't bootstrapped yet,
        //    upload existing local courses, lectures, blocks, and preferences.
        if (!this.bootstrapped && this.lastServerSeq === 0 && pulledCount === 0) {
          const bootstrapOps = this.storeBridge.exportBootstrapSyncOps();
          if (bootstrapOps.length > 0) {
            const existingIds = new Set(this.pendingOps.map((op) => op.clientOpId));
            for (const op of bootstrapOps) {
              if (!existingIds.has(op.clientOpId)) {
                existingIds.add(op.clientOpId);
                this.pendingOps.push({ ...op, lectureId: op.lectureId ?? '' });
              }
            }
          }
          this.bootstrapped = true;
          this.persistState();
        } else if (!this.bootstrapped) {
          this.bootstrapped = true;
          this.persistState();
        }

        // 3. Push queued local ops in bounded batches of <= 100.
        const rebalanceLectureIds = new Set<string>();
        const convergenceEntityKeys = new Set<string>();
        let needsConvergencePull = false;
        let pushedAny = false;

        while (this.pendingOps.length > 0 && !isStaleRun()) {
          const batch = this.pendingOps.slice(0, PUSH_BATCH_SIZE);
          this.inFlightBatchCount = batch.length;
          let pushRes: Awaited<ReturnType<CloudSyncClient['pushOps']>>;
          try {
            pushRes = await this.client.pushOps(batch);
          } finally {
            if (!isStaleRun()) {
              this.inFlightBatchCount = 0;
            }
          }
          if (isStaleRun()) return;
          pushedAny = true;

          const resultByClientOpId = new Map(pushRes.results.map((r) => [r.clientOpId, r]));
          const remaining: CloudSyncOpInput[] = [];
          let promotedAny = false;

          for (const op of batch) {
            const res = resultByClientOpId.get(op.clientOpId);
            if (!res) {
              remaining.push(op);
              continue;
            }
            if (res.outcome === 'APPLIED' || res.outcome === 'DUPLICATE') {
              this.recordAcknowledgedClientOpId(op.clientOpId);
              this.recordBlockRevision(op.entityId, res.revision, res.outcome === 'APPLIED');
              if (
                res.outcome === 'APPLIED' &&
                res.serverSeq !== null &&
                !isFieldPartialLocalOp(op)
              ) {
                this.recordLocalAppliedSeq(op, res.serverSeq);
              }
              for (const key of collectOpEntityKeys(op)) {
                const pruned = this.pruneDeferredRemoteOpsForKey(
                  key,
                  op,
                  res.outcome,
                  res.serverSeq,
                );
                if (pruned.hasRemaining) {
                  convergenceEntityKeys.add(key);
                } else {
                  convergenceEntityKeys.delete(key);
                }
                for (const extraKey of pruned.extraConvergenceKeys) {
                  convergenceEntityKeys.add(extraKey);
                }
              }
              continue;
            }
            if (res.outcome === 'CONFLICT') {
              if (res.conflictReason === 'REVISION_MISMATCH') {
                needsConvergencePull = true;
              }
              // ADR-003 USER_LOCKED, REVISION_MISMATCH, and terminal validation/already-exists
              // conflicts drop the local op so outbox never wedges and converge deferred remote ops.
              for (const key of collectOpEntityKeys(op)) {
                convergenceEntityKeys.add(key);
              }
              continue;
            }
            if (
              res.outcome === 'NOT_FOUND' &&
              res.conflictReason === 'BLOCK_NOT_FOUND' &&
              op.opKind === 'user_edit_block' &&
              op.lectureId &&
              !op.clientOpId.startsWith('promote_ins:') &&
              typeof op.payload.sortKey === 'string' &&
              op.payload.sortKey.length > 0 &&
              typeof op.payload.contentMd === 'string'
            ) {
              // Defense-in-depth: if a local user edit targets a block never inserted on the server,
              // promote it once to insert_block so typed notes are never silently dropped.
              remaining.push({
                ...op,
                clientOpId: `promote_ins:${op.clientOpId}`.slice(0, 128),
                opKind: 'insert_block',
                actor: 'user',
                baseRevision: 0,
                payload: {
                  ...op.payload,
                  type: op.payload.type ?? 'paragraph',
                  status: 'user_locked',
                },
              });
              promotedAny = true;
              continue;
            }
            // NOT_FOUND or INVALID: drop unrecoverable op to avoid infinite retry loop,
            // and converge any deferred external ops for the entity.
            for (const key of collectOpEntityKeys(op)) {
              convergenceEntityKeys.add(key);
            }
          }

          const batchIds = new Set(batch.map((op) => op.clientOpId));
          const tail = this.pendingOps.filter((op) => !batchIds.has(op.clientOpId));
          this.pendingOps = [...remaining, ...tail];
          for (const lectureId of pushRes.shouldRebalanceLectureIds) {
            rebalanceLectureIds.add(lectureId);
          }
          this.persistState();

          if (!promotedAny && remaining.length === batch.length) {
            break;
          }
        }
        if (isStaleRun()) return;

        // 4. Trigger server-only rebalance (ADR-003) when requested.
        for (const lectureId of rebalanceLectureIds) {
          if (isStaleRun()) return;
          const rebalanced = await this.client.rebalanceLecture(lectureId);
          if (isStaleRun()) return;
          const changed = this.storeBridge.applyRebalanceKeyMap(lectureId, rebalanced.keyMap);
          if (rebalanced.serverSeq > this.lastServerSeq) {
            this.lastServerSeq = rebalanced.serverSeq;
          }
          if (changed) {
            this.storeBridge.onRemoteStateApplied({ changed: true, preferencesChanged: false });
          }
          this.persistState();
        }
        if (isStaleRun()) return;

        // 4b. Replay any Step-1 deferred external ops for entities whose local push conflicted
        //     or whose pending ops have since been drained (e.g., via keepalive or drop).
        let needsEvictionCatchupPull = false;
        if (convergenceEntityKeys.size > 0 || this.deferredRemoteOpsByEntity.size > 0) {
          const activePendingKeys = this.collectPendingEntityKeys();
          for (const key of this.deferredRemoteOpsByEntity.keys()) {
            if (!activePendingKeys.has(key)) {
              convergenceEntityKeys.add(key);
            }
          }
          if (convergenceEntityKeys.size > 0) {
            this.replayDeferredRemoteOpsForKeys(convergenceEntityKeys);
            this.persistState();
          }
        }
        if (
          this.deferredRemoteOpsByEntity.size === 0 &&
          this.pendingOps.length === 0 &&
          this.evictedDeferredMinSeq !== null
        ) {
          this.lastServerSeq = Math.max(
            0,
            Math.min(this.lastServerSeq, this.evictedDeferredMinSeq - 1),
          );
          this.evictedDeferredMinSeq = null;
          needsEvictionCatchupPull = true;
          this.persistState();
        }

        // 5. Pull once more if we pushed ops, saw a revision conflict, rebalanced, or need eviction catch-up.
        if (
          pushedAny ||
          needsConvergencePull ||
          rebalanceLectureIds.size > 0 ||
          needsEvictionCatchupPull
        ) {
          await this.pullAllRemoteOps(
            runGen,
            scopeAtStart,
            needsConvergencePull ? convergenceEntityKeys : undefined,
            needsEvictionCatchupPull,
          );
          if (isStaleRun()) return;
          if (needsEvictionCatchupPull && this.evictedDeferredMinSeq === null) {
            this.localAppliedSeqByEntity.clear();
          }
        }

        if (isStaleRun()) return;
        this.lastSyncedAt = this.clock();
        this.lastError = null;
        this.setStatus('synced');
      } catch (err) {
        if (isStaleRun()) return;
        if (err instanceof CloudSyncError) {
          if (err.reason === 'AUTH_REQUIRED') {
            this.lastError = err.userMessage;
            this.setStatus('local');
            this.onAuthUnauthorized?.();
          } else if (err.reason === 'NETWORK_UNAVAILABLE' || err.reason === 'SERVICE_UNAVAILABLE') {
            this.lastError = err.userMessage;
            this.setStatus('offline');
          } else {
            this.lastError = err.userMessage;
            this.setStatus('error');
          }
        } else {
          this.lastError = 'Could not reach the cloud service. Check your connection and try again.';
          this.setStatus('offline');
        }
      } finally {
        settled = true;
        if (currentPromise !== null && this.syncInFlight === currentPromise) {
          this.syncInFlight = null;
          if (this.syncQueuedAgain && !isStaleRun()) {
            this.syncQueuedAgain = false;
            void this.syncNow();
          }
        }
      }
    })();

    currentPromise = run;
    if (!settled && !isStaleRun()) {
      this.syncInFlight = run;
    }
    return run;
  }

  /**
   * Optional R2 audio upload helper that degrades cleanly when the server has R2 unbound (503).
   */
  async tryUploadLectureAudio(lectureId: string, oggBytes: Uint8Array): Promise<boolean> {
    if (this.disposed || !(await this.client.canAuthenticate())) return false;
    try {
      await this.client.uploadAudio(lectureId, oggBytes);
      return true;
    } catch (err) {
      if (err instanceof CloudSyncError && (err.status === 503 || err.reason === 'SERVICE_UNAVAILABLE')) {
        // Free-tier live Worker without R2 binding degrades cleanly without failing note sync.
        return false;
      }
      return false;
    }
  }

  /**
   * Optional R2 audio delete helper that degrades cleanly when R2 is unavailable (503) or absent (404).
   */
  async tryDeleteLectureAudio(lectureId: string): Promise<void> {
    if (this.disposed || !(await this.client.canAuthenticate())) return;
    try {
      await this.client.deleteAudio(lectureId);
    } catch {
      // Best-effort cloud audio cleanup; never blocks local delete.
    }
  }

  dispose(): void {
    this.disposed = true;
    this.sessionGen += 1;
    this.syncInFlight = null;
    this.syncQueuedAgain = false;
    this.inFlightBatchCount = 0;
    this.clearFlushTimer();
    this.deferredRemoteOpsByEntity.clear();
    this.evictedDeferredMinSeq = null;
    this.localAppliedSeqByEntity.clear();
    this.listeners.clear();
  }

  private async pullAllRemoteOps(
    runGen: number,
    scopeAtStart: string | null,
    overrideEntityKeys?: ReadonlySet<string>,
    respectLocalAppliedSeq = false,
  ): Promise<number> {
    const isStaleRun = () =>
      this.disposed || this.sessionGen !== runGen || this.activeScopeKey !== scopeAtStart;
    let totalPulled = 0;
    let pages = 0;
    let hasMore = true;

    while (hasMore && pages < MAX_PULL_PAGES_PER_SYNC && !isStaleRun()) {
      pages += 1;
      const pulled = await this.client.pullOps(this.lastServerSeq, PULL_PAGE_LIMIT);
      if (isStaleRun()) return totalPulled;
      if (pulled.ops.length > 0) {
        totalPulled += pulled.ops.length;
        const pendingEntityKeys = this.collectPendingEntityKeys();
        const externalOps: CloudSyncOpRecord[] = [];
        for (const rawOp of pulled.ops) {
          const isSelfEcho = this.acknowledgedClientOpIds.has(rawOp.clientOpId);
          this.recordBlockRevision(rawOp.entityId, rawOp.resultingRevision, !isSelfEcho);
          if (isSelfEcho) {
            continue;
          }
          let op: CloudSyncOpRecord | null = rawOp;
          if (respectLocalAppliedSeq && this.localAppliedSeqByEntity.size > 0) {
            op = this.filterSupersededCatchupOp(rawOp);
            if (!op) continue;
          }
          const opKeys = collectOpEntityKeys(op);
          if (
            pendingEntityKeys.size > 0 &&
            !BYPASS_PENDING_DEFERRAL_OP_KINDS.has(op.opKind)
          ) {
            const matchedPendingKeys = opKeys.filter(
              (k) => pendingEntityKeys.has(k) && !overrideEntityKeys?.has(k),
            );
            if (matchedPendingKeys.length > 0) {
              this.recordDeferredRemoteOp(matchedPendingKeys, op);
              continue;
            }
          }
          if (overrideEntityKeys && overrideEntityKeys.size > 0) {
            for (const key of opKeys) {
              if (overrideEntityKeys.has(key)) {
                this.deferredRemoteOpsByEntity.delete(key);
              }
            }
          }
          externalOps.push(op);
        }
        if (externalOps.length > 0) {
          const applied = this.storeBridge.applyRemoteSyncOps(externalOps);
          if (applied.changed || applied.preferencesChanged) {
            this.storeBridge.onRemoteStateApplied(applied);
          }
        }
      }
      if (pulled.latestSeq > this.lastServerSeq) {
        this.lastServerSeq = pulled.latestSeq;
      }
      hasMore = pulled.hasMore && pulled.ops.length > 0;
      this.persistState();
    }

    return totalPulled;
  }

  private recordBlockRevision(entityId: string, revision: number | null, overwrite: boolean): void {
    if (revision === null || !Number.isSafeInteger(revision) || revision < 0) return;
    if (entityId === '__proto__') return;
    const prevRev = Object.hasOwn(this.blockRevisions, entityId)
      ? this.blockRevisions[entityId]
      : undefined;
    if (overwrite || prevRev === undefined || revision > prevRev) {
      this.blockRevisions[entityId] = revision;
    }
  }

  private recordLocalAppliedSeq(op: CloudSyncOpInput, serverSeq: number): void {
    for (const key of collectOpEntityKeys(op)) {
      const prev = this.localAppliedSeqByEntity.get(key);
      if (prev === undefined || serverSeq > prev) {
        this.localAppliedSeqByEntity.set(key, serverSeq);
      }
    }
    while (this.localAppliedSeqByEntity.size > MAX_DEFERRED_REMOTE_ENTITIES) {
      const oldestKey = this.localAppliedSeqByEntity.keys().next().value;
      if (oldestKey === undefined) break;
      this.localAppliedSeqByEntity.delete(oldestKey);
    }
  }

  private filterSupersededCatchupOp(op: CloudSyncOpRecord): CloudSyncOpRecord | null {
    const primaryKey = pendingEntityKey(op.lectureId, op.entityId);
    const primaryAppliedSeq = this.localAppliedSeqByEntity.get(primaryKey);
    const primarySuperseded = primaryAppliedSeq !== undefined && op.serverSeq <= primaryAppliedSeq;
    if (op.opKind === 'replace_block') {
      const repId = op.payload?.replacement?.id;
      if (typeof repId === 'string' && repId.length > 0 && repId !== op.entityId) {
        const repKey = pendingEntityKey(op.lectureId, repId);
        const repAppliedSeq = this.localAppliedSeqByEntity.get(repKey);
        const repSuperseded = repAppliedSeq !== undefined && op.serverSeq <= repAppliedSeq;
        if (primarySuperseded && repSuperseded) return null;
        if (primarySuperseded) return synthesizeReplacementInsertOp(op);
        if (repSuperseded) return synthesizeReplacedRetractOp(op);
      }
    }
    return primarySuperseded ? null : op;
  }

  private recordAcknowledgedClientOpId(clientOpId: string): void {
    if (!clientOpId) return;
    if (this.acknowledgedClientOpIds.has(clientOpId)) {
      this.acknowledgedClientOpIds.delete(clientOpId);
    }
    this.acknowledgedClientOpIds.add(clientOpId);
    while (this.acknowledgedClientOpIds.size > MAX_ACKNOWLEDGED_OP_IDS) {
      const oldest = this.acknowledgedClientOpIds.values().next().value;
      if (oldest === undefined) break;
      this.acknowledgedClientOpIds.delete(oldest);
    }
  }

  private collectPendingEntityKeys(): Set<string> {
    const keys = new Set<string>();
    for (const op of this.pendingOps) {
      for (const key of collectOpEntityKeys(op)) {
        keys.add(key);
      }
    }
    return keys;
  }

  private noteEvictedDeferredSeq(serverSeq: number): void {
    if (this.evictedDeferredMinSeq === null || serverSeq < this.evictedDeferredMinSeq) {
      this.evictedDeferredMinSeq = serverSeq;
    }
  }

  private recordDeferredRemoteOp(keys: readonly string[], op: CloudSyncOpRecord): void {
    for (const key of keys) {
      let bucket = this.deferredRemoteOpsByEntity.get(key);
      if (!bucket) {
        bucket = new Map<number, CloudSyncOpRecord>();
        this.deferredRemoteOpsByEntity.set(key, bucket);
      }
      bucket.set(op.serverSeq, op);
      while (bucket.size > MAX_DEFERRED_OPS_PER_ENTITY) {
        const oldestSeq = bucket.keys().next().value;
        if (oldestSeq === undefined) break;
        bucket.delete(oldestSeq);
        this.noteEvictedDeferredSeq(oldestSeq);
      }
    }
    while (this.deferredRemoteOpsByEntity.size > MAX_DEFERRED_REMOTE_ENTITIES) {
      const oldestKey = this.deferredRemoteOpsByEntity.keys().next().value;
      if (oldestKey === undefined) break;
      const evictedBucket = this.deferredRemoteOpsByEntity.get(oldestKey);
      this.deferredRemoteOpsByEntity.delete(oldestKey);
      if (evictedBucket) {
        for (const seq of evictedBucket.keys()) {
          this.noteEvictedDeferredSeq(seq);
        }
      }
    }
  }

  private pruneDeferredRemoteOpsForKey(
    key: string,
    localOp: CloudSyncOpInput,
    outcome: 'APPLIED' | 'DUPLICATE',
    serverSeq: number | null,
  ): { hasRemaining: boolean; extraConvergenceKeys: string[] } {
    const deferred = this.deferredRemoteOpsByEntity.get(key);
    if (!deferred || deferred.size === 0) {
      return { hasRemaining: false, extraConvergenceKeys: [] };
    }
    const isPartialLocalOp = outcome === 'APPLIED' && isFieldPartialLocalOp(localOp);
    const extraConvergenceKeys: string[] = [];
    const nextBucket = new Map<number, CloudSyncOpRecord>();

    for (const [seq, entry] of deferred.entries()) {
      if (this.acknowledgedClientOpIds.has(entry.clientOpId)) {
        continue;
      }
      const isNewerThanLocal =
        serverSeq === null ? outcome === 'DUPLICATE' : entry.serverSeq > serverSeq;
      if (isNewerThanLocal) {
        nextBucket.set(seq, entry);
        continue;
      }
      if (isPartialLocalOp && CONTENT_BEARING_BLOCK_OP_KINDS.has(entry.opKind)) {
        const preserved = adjustContentOpForLaterUnlock(entry, localOp.entityId, serverSeq);
        nextBucket.set(seq, preserved);
        continue;
      }
      if (entry.opKind === 'replace_block') {
        const rep = entry.payload?.replacement;
        if (rep && typeof rep.id === 'string' && rep.id.length > 0 && rep.id !== entry.entityId) {
          const oldKey = pendingEntityKey(entry.lectureId, entry.entityId);
          const repKey = pendingEntityKey(entry.lectureId, rep.id);
          if (key === oldKey) {
            const synthesizedInsert = synthesizeReplacementInsertOp(entry);
            if (synthesizedInsert) {
              this.recordDeferredRemoteOp([repKey], synthesizedInsert);
              extraConvergenceKeys.push(repKey);
            }
          } else if (key === repKey) {
            this.recordDeferredRemoteOp([oldKey], synthesizeReplacedRetractOp(entry));
            extraConvergenceKeys.push(oldKey);
          }
        }
      }
    }

    if (nextBucket.size > 0) {
      this.deferredRemoteOpsByEntity.set(key, nextBucket);
      return { hasRemaining: true, extraConvergenceKeys };
    }
    this.deferredRemoteOpsByEntity.delete(key);
    return { hasRemaining: false, extraConvergenceKeys };
  }

  private replayDeferredRemoteOpsForKeys(keys: ReadonlySet<string>): void {
    const activePendingKeys = this.collectPendingEntityKeys();
    const bySeq = new Map<number, CloudSyncOpRecord>();
    for (const key of keys) {
      if (activePendingKeys.has(key)) continue;
      const deferred = this.deferredRemoteOpsByEntity.get(key);
      if (!deferred) continue;
      this.deferredRemoteOpsByEntity.delete(key);
      for (const op of deferred.values()) {
        if (!this.acknowledgedClientOpIds.has(op.clientOpId)) {
          bySeq.set(op.serverSeq, op);
        }
      }
    }
    if (bySeq.size === 0) return;
    const ordered = Array.from(bySeq.values()).sort((a, b) => a.serverSeq - b.serverSeq);
    const applied = this.storeBridge.applyRemoteSyncOps(ordered);
    if (applied.changed || applied.preferencesChanged) {
      this.storeBridge.onRemoteStateApplied(applied);
    }
  }

  private getPersistedLastServerSeq(): number {
    let minDeferredSeq =
      this.evictedDeferredMinSeq !== null ? this.evictedDeferredMinSeq : Number.POSITIVE_INFINITY;
    for (const bucket of this.deferredRemoteOpsByEntity.values()) {
      for (const seq of bucket.keys()) {
        if (seq < minDeferredSeq) {
          minDeferredSeq = seq;
        }
      }
    }
    if (!Number.isFinite(minDeferredSeq)) {
      return this.lastServerSeq;
    }
    return Math.max(0, Math.min(this.lastServerSeq, minDeferredSeq - 1));
  }

  private scheduleDebouncedFlush(): void {
    this.clearFlushTimer();
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.syncNow();
    }, this.debounceMs);
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private resolveCurrentScopeKey(): string {
    const rawKey = this.getUserScopeKey() ?? 'default';
    return sanitizeScopeKey(this.client.baseUrl, rawKey);
  }

  private ensureScopeLoaded(): void {
    const scope = this.resolveCurrentScopeKey();
    if (this.activeScopeKey === scope) return;
    if (this.activeScopeKey !== null) {
      this.sessionGen += 1;
      this.clearFlushTimer();
      this.syncInFlight = null;
      this.syncQueuedAgain = false;
      this.inFlightBatchCount = 0;
    }
    this.activeScopeKey = scope;
    this.lastServerSeq = 0;
    this.pendingOps = [];
    this.blockRevisions = createBlockRevisionsMap();
    this.bootstrapped = false;
    this.acknowledgedClientOpIds.clear();
    this.deferredRemoteOpsByEntity.clear();
    this.evictedDeferredMinSeq = null;
    this.localAppliedSeqByEntity.clear();

    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(`${SYNC_STATE_PREFIX}${scope}`);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedCloudSyncState>;
      if (!isPlainRecord(parsed)) return;
      if (
        typeof parsed.lastServerSeq === 'number' &&
        Number.isSafeInteger(parsed.lastServerSeq) &&
        parsed.lastServerSeq >= 0
      ) {
        this.lastServerSeq = parsed.lastServerSeq;
      }
      if (Array.isArray(parsed.pendingOps)) {
        this.pendingOps = parsed.pendingOps.filter(isValidPersistedOpInput).slice(-MAX_PENDING_OPS);
      }
      if (isPlainRecord(parsed.blockRevisions)) {
        const safeRevs = createBlockRevisionsMap();
        for (const [key, val] of Object.entries(parsed.blockRevisions)) {
          if (
            key !== '__proto__' &&
            typeof val === 'number' &&
            Number.isSafeInteger(val) &&
            val >= 0
          ) {
            safeRevs[key] = val;
          }
        }
        this.blockRevisions = safeRevs;
      }
      this.bootstrapped = parsed.bootstrapped === true;
      if (Array.isArray(parsed.acknowledgedClientOpIds)) {
        for (const rawId of parsed.acknowledgedClientOpIds.slice(-MAX_ACKNOWLEDGED_OP_IDS)) {
          if (typeof rawId === 'string' && rawId.length > 0) {
            this.acknowledgedClientOpIds.add(rawId);
          }
        }
      }
    } catch {
      // Ignore malformed stored sync state
    }
  }

  private persistState(): void {
    if (!this.storage || !this.activeScopeKey) return;
    const payload: PersistedCloudSyncState = {
      lastServerSeq: this.getPersistedLastServerSeq(),
      pendingOps: this.pendingOps,
      blockRevisions: this.blockRevisions,
      bootstrapped: this.bootstrapped,
      acknowledgedClientOpIds: Array.from(this.acknowledgedClientOpIds),
    };
    try {
      this.storage.setItem(`${SYNC_STATE_PREFIX}${this.activeScopeKey}`, JSON.stringify(payload));
    } catch {
      // Ignore quota/privacy errors
    }
  }

  private setStatus(next: CloudSyncStatus): void {
    this.status = next;
    this.emitChange();
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
