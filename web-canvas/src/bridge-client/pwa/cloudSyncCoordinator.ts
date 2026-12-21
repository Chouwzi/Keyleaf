import {
  CloudSyncClient,
  CloudSyncError,
  type CloudSyncOpInput,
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
const MAX_DEFERRED_REMOTE_ENTITIES = 500;
const PUSH_BATCH_SIZE = 100;
const PULL_PAGE_LIMIT = 500;
const MAX_PULL_PAGES_PER_SYNC = 100;

const BYPASS_PENDING_DEFERRAL_OP_KINDS: ReadonlySet<CloudSyncOpRecord['opKind']> = new Set([
  'rebalance_lecture_keys',
  'delete_course',
  'delete_lecture',
]);

interface PersistedCloudSyncState {
  lastServerSeq: number;
  pendingOps: CloudSyncOpInput[];
  blockRevisions: Record<string, number>;
  bootstrapped: boolean;
  acknowledgedClientOpIds?: string[];
}

function pendingEntityKey(lectureId: string | undefined, entityId: string): string {
  return `${lectureId ?? ''}::${entityId}`;
}

function collectInputOpEntityKeys(op: CloudSyncOpInput): string[] {
  const keys = [pendingEntityKey(op.lectureId, op.entityId)];
  const repId = op.payload.replacement?.id;
  if (typeof repId === 'string' && repId.length > 0 && repId !== op.entityId) {
    keys.push(pendingEntityKey(op.lectureId, repId));
  }
  return keys;
}

function collectRecordOpEntityKeys(op: CloudSyncOpRecord): string[] {
  const keys = [pendingEntityKey(op.lectureId, op.entityId)];
  const repId = op.payload.replacement?.id;
  if (typeof repId === 'string' && repId.length > 0 && repId !== op.entityId) {
    keys.push(pendingEntityKey(op.lectureId, repId));
  }
  return keys;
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

function sanitizeScopeKey(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96) || 'default';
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
  private readonly storage: Storage | null;
  private readonly debounceMs: number;
  private readonly clock: () => number;
  private readonly onAuthUnauthorized?: () => void;

  private activeScopeKey: string | null = null;
  private lastServerSeq = 0;
  private pendingOps: CloudSyncOpInput[] = [];
  private blockRevisions: Record<string, number> = {};
  private bootstrapped = false;
  private acknowledgedClientOpIds = new Set<string>();
  private deferredRemoteOpsByEntity = new Map<string, CloudSyncOpRecord[]>();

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
    const rev = this.blockRevisions[blockId];
    return typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 0 ? rev : null;
  }

  onAuthChanged(authenticated: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!authenticated) {
      this.clearFlushTimer();
      this.activeScopeKey = null;
      this.lastServerSeq = 0;
      this.pendingOps = [];
      this.inFlightBatchCount = 0;
      this.blockRevisions = {};
      this.bootstrapped = false;
      this.acknowledgedClientOpIds.clear();
      this.deferredRemoteOpsByEntity.clear();
      this.lastSyncedAt = null;
      this.lastError = null;
      this.setStatus('local');
      return Promise.resolve();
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
    this.clearFlushTimer();
    const scopeAtStart = this.activeScopeKey;
    const batch = this.pendingOps.slice(0, PUSH_BATCH_SIZE);
    const batchById = new Map(batch.map((op) => [op.clientOpId, op]));
    void this.client
      .pushOps(batch, { keepalive: true })
      .then((pushRes) => {
        if (this.disposed || this.activeScopeKey !== scopeAtStart) return;
        const acked = new Set<string>();
        const unblockedKeys = new Set<string>();
        for (const res of pushRes.results) {
          if (res.outcome !== 'APPLIED' && res.outcome !== 'DUPLICATE') continue;
          acked.add(res.clientOpId);
          this.recordAcknowledgedClientOpId(res.clientOpId);
          const matchedOp = batchById.get(res.clientOpId);
          if (matchedOp) {
            if (res.revision !== null) {
              const prevRev = this.blockRevisions[matchedOp.entityId];
              if (prevRev === undefined || res.revision > prevRev) {
                this.blockRevisions[matchedOp.entityId] = res.revision;
              }
            }
            for (const key of collectInputOpEntityKeys(matchedOp)) {
              if (this.pruneDeferredRemoteOpsForKey(key, res.outcome, res.serverSeq)) {
                unblockedKeys.add(key);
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
    if (!(await this.client.canAuthenticate())) {
      this.setStatus('local');
      return;
    }
    if (this.syncInFlight) {
      this.syncQueuedAgain = true;
      return this.syncInFlight;
    }

    this.ensureScopeLoaded();
    this.clearFlushTimer();

    const run = (async () => {
      this.lastError = null;
      this.setStatus('syncing');
      try {
        // 1. Pull remote ops first so local state converges before pushing.
        const pulledCount = await this.pullAllRemoteOps(false);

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

        while (this.pendingOps.length > 0 && !this.disposed) {
          const batch = this.pendingOps.slice(0, PUSH_BATCH_SIZE);
          this.inFlightBatchCount = batch.length;
          let pushRes: Awaited<ReturnType<CloudSyncClient['pushOps']>>;
          try {
            pushRes = await this.client.pushOps(batch);
          } finally {
            this.inFlightBatchCount = 0;
          }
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
              if (res.revision !== null) {
                const prevRev = this.blockRevisions[op.entityId];
                if (
                  res.outcome === 'APPLIED' ||
                  prevRev === undefined ||
                  res.revision > prevRev
                ) {
                  this.blockRevisions[op.entityId] = res.revision;
                }
              }
              for (const key of collectInputOpEntityKeys(op)) {
                const hasNewerDeferred = this.pruneDeferredRemoteOpsForKey(
                  key,
                  res.outcome,
                  res.serverSeq,
                );
                if (hasNewerDeferred) {
                  convergenceEntityKeys.add(key);
                } else {
                  convergenceEntityKeys.delete(key);
                }
              }
              continue;
            }
            if (res.outcome === 'CONFLICT') {
              if (res.conflictReason === 'USER_LOCKED') {
                // ADR-003: user_locked blocks win; drop conflicting AI mutation and converge.
                for (const key of collectInputOpEntityKeys(op)) {
                  convergenceEntityKeys.add(key);
                }
                continue;
              }
              if (res.conflictReason === 'REVISION_MISMATCH') {
                needsConvergencePull = true;
                for (const key of collectInputOpEntityKeys(op)) {
                  convergenceEntityKeys.add(key);
                }
                continue;
              }
              // Drop terminal validation/already-exists conflict so outbox never wedges;
              // converge any deferred external ops for the entity so remote state is preserved.
              for (const key of collectInputOpEntityKeys(op)) {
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
            for (const key of collectInputOpEntityKeys(op)) {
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

        // 4. Trigger server-only rebalance (ADR-003) when requested.
        for (const lectureId of rebalanceLectureIds) {
          if (this.disposed) break;
          const rebalanced = await this.client.rebalanceLecture(lectureId);
          const changed = this.storeBridge.applyRebalanceKeyMap(lectureId, rebalanced.keyMap);
          if (rebalanced.serverSeq > this.lastServerSeq) {
            this.lastServerSeq = rebalanced.serverSeq;
          }
          if (changed) {
            this.storeBridge.onRemoteStateApplied({ changed: true, preferencesChanged: false });
          }
          this.persistState();
        }

        // 4b. Replay any Step-1 deferred external ops for entities whose local push conflicted
        //     or whose pending ops have since been drained (e.g., via keepalive or drop).
        if (
          !this.disposed &&
          (convergenceEntityKeys.size > 0 || this.deferredRemoteOpsByEntity.size > 0)
        ) {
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

        // 5. Pull once more if we pushed ops, saw a revision conflict, or rebalanced, advancing lastServerSeq.
        if (pushedAny || needsConvergencePull || rebalanceLectureIds.size > 0) {
          await this.pullAllRemoteOps(needsConvergencePull);
        }

        this.lastSyncedAt = this.clock();
        this.lastError = null;
        this.setStatus('synced');
      } catch (err) {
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
        this.syncInFlight = null;
        if (this.syncQueuedAgain && !this.disposed) {
          this.syncQueuedAgain = false;
          void this.syncNow();
        }
      }
    })();

    this.syncInFlight = run;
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
    this.clearFlushTimer();
    this.deferredRemoteOpsByEntity.clear();
    this.listeners.clear();
  }

  private async pullAllRemoteOps(allowPendingEntityOverride = false): Promise<number> {
    let totalPulled = 0;
    let pages = 0;
    let hasMore = true;

    while (hasMore && pages < MAX_PULL_PAGES_PER_SYNC && !this.disposed) {
      pages += 1;
      const pulled = await this.client.pullOps(this.lastServerSeq, PULL_PAGE_LIMIT);
      if (pulled.ops.length > 0) {
        totalPulled += pulled.ops.length;
        const pendingEntityKeys = allowPendingEntityOverride
          ? null
          : this.collectPendingEntityKeys();
        const externalOps: CloudSyncOpRecord[] = [];
        for (const op of pulled.ops) {
          const isSelfEcho = this.acknowledgedClientOpIds.has(op.clientOpId);
          if (op.resultingRevision !== null) {
            const prevRev = this.blockRevisions[op.entityId];
            if (!isSelfEcho || prevRev === undefined || op.resultingRevision > prevRev) {
              this.blockRevisions[op.entityId] = op.resultingRevision;
            }
          }
          if (isSelfEcho) {
            continue;
          }
          const opKeys = collectRecordOpEntityKeys(op);
          if (
            pendingEntityKeys &&
            pendingEntityKeys.size > 0 &&
            !BYPASS_PENDING_DEFERRAL_OP_KINDS.has(op.opKind)
          ) {
            const matchedPendingKeys = opKeys.filter((k) => pendingEntityKeys.has(k));
            if (matchedPendingKeys.length > 0) {
              this.recordDeferredRemoteOp(matchedPendingKeys, op);
              continue;
            }
          }
          if (allowPendingEntityOverride) {
            for (const key of opKeys) {
              this.deferredRemoteOpsByEntity.delete(key);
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
      for (const key of collectInputOpEntityKeys(op)) {
        keys.add(key);
      }
    }
    return keys;
  }

  private recordDeferredRemoteOp(keys: readonly string[], op: CloudSyncOpRecord): void {
    for (const key of keys) {
      let bucket = this.deferredRemoteOpsByEntity.get(key);
      if (!bucket) {
        bucket = [];
        this.deferredRemoteOpsByEntity.set(key, bucket);
      }
      if (!bucket.some((existing) => existing.serverSeq === op.serverSeq)) {
        bucket.push(op);
      }
    }
    while (this.deferredRemoteOpsByEntity.size > MAX_DEFERRED_REMOTE_ENTITIES) {
      const oldestKey = this.deferredRemoteOpsByEntity.keys().next().value;
      if (oldestKey === undefined) break;
      this.deferredRemoteOpsByEntity.delete(oldestKey);
    }
  }

  private pruneDeferredRemoteOpsForKey(
    key: string,
    outcome: 'APPLIED' | 'DUPLICATE',
    serverSeq: number | null,
  ): boolean {
    const deferred = this.deferredRemoteOpsByEntity.get(key);
    if (!deferred || deferred.length === 0) {
      return false;
    }
    if (outcome === 'APPLIED' && serverSeq === null) {
      this.deferredRemoteOpsByEntity.delete(key);
      return false;
    }
    const remaining = deferred.filter(
      (entry) =>
        !this.acknowledgedClientOpIds.has(entry.clientOpId) &&
        (serverSeq === null ? outcome === 'DUPLICATE' : entry.serverSeq > serverSeq),
    );
    if (remaining.length > 0) {
      this.deferredRemoteOpsByEntity.set(key, remaining);
      return true;
    }
    this.deferredRemoteOpsByEntity.delete(key);
    return false;
  }

  private replayDeferredRemoteOpsForKeys(keys: ReadonlySet<string>): void {
    const activePendingKeys = this.collectPendingEntityKeys();
    const bySeq = new Map<number, CloudSyncOpRecord>();
    for (const key of keys) {
      if (activePendingKeys.has(key)) continue;
      const deferred = this.deferredRemoteOpsByEntity.get(key);
      if (!deferred) continue;
      this.deferredRemoteOpsByEntity.delete(key);
      for (const op of deferred) {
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
    if (this.deferredRemoteOpsByEntity.size === 0) {
      return this.lastServerSeq;
    }
    let minDeferredSeq = Number.POSITIVE_INFINITY;
    for (const ops of this.deferredRemoteOpsByEntity.values()) {
      for (const op of ops) {
        if (op.serverSeq < minDeferredSeq) {
          minDeferredSeq = op.serverSeq;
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

  private ensureScopeLoaded(): void {
    const rawKey = this.getUserScopeKey() ?? 'default';
    const scope = sanitizeScopeKey(`${this.client.baseUrl}::${rawKey}`);
    if (this.activeScopeKey === scope) return;
    this.activeScopeKey = scope;
    this.lastServerSeq = 0;
    this.pendingOps = [];
    this.blockRevisions = {};
    this.bootstrapped = false;
    this.acknowledgedClientOpIds.clear();
    this.deferredRemoteOpsByEntity.clear();

    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(`${SYNC_STATE_PREFIX}${scope}`);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedCloudSyncState>;
      if (!parsed || typeof parsed !== 'object') return;
      if (
        typeof parsed.lastServerSeq === 'number' &&
        Number.isSafeInteger(parsed.lastServerSeq) &&
        parsed.lastServerSeq >= 0
      ) {
        this.lastServerSeq = parsed.lastServerSeq;
      }
      if (Array.isArray(parsed.pendingOps)) {
        this.pendingOps = parsed.pendingOps.slice(-MAX_PENDING_OPS);
      }
      if (
        parsed.blockRevisions &&
        typeof parsed.blockRevisions === 'object' &&
        !Array.isArray(parsed.blockRevisions)
      ) {
        this.blockRevisions = { ...parsed.blockRevisions };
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
