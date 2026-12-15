import type {
  LectureRecord,
  PullOpsResult,
  RebalanceResult,
  SyncConflictReason,
  SyncOpInput,
  SyncOpPayload,
  SyncOpRecord,
  SyncOpResult,
  SyncOutcome,
  SyncStorageBackend,
} from './opLogSync';
import {
  CloudApiError,
  normalizeUuid,
  validateUpstreamUrl,
  type BlockStatus,
  type BlockType,
  type CalloutKind,
  type NoteBlockRecord,
} from './types';

const MAX_POSTGREST_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB

export interface SupabasePostgrestConfig {
  supabaseUrl: string;
  anonKey: string;
  serviceRoleKey?: string;
  userBearerToken?: string;
  fetchFn?: typeof fetch;
}

const ENTITY_RPC_OP_KINDS: ReadonlySet<string> = new Set([
  'upsert_course',
  'delete_course',
  'upsert_lecture',
  'delete_lecture',
  'update_preferences',
]);

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_POSTGREST_RESPONSE_BYTES) {
        await reader.cancel();
        throw new CloudApiError(502, 'INTERNAL_ERROR');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(combined));
  } catch {
    throw new CloudApiError(502, 'INTERNAL_ERROR');
  }
}

/**
 * Zero-dependency Web-Standard fetch client for Supabase PostgREST RPCs and RLS-protected tables.
 * Forwards the caller's verified JWT (`Authorization: Bearer <jwt>`) + `apikey: SUPABASE_ANON_KEY`
 * so Postgres `ENABLE + FORCE ROW LEVEL SECURITY` and `SECURITY INVOKER` RPCs execute strictly
 * under `auth.uid()`.
 */
export class SupabasePostgrestStorageBackend implements SyncStorageBackend {
  private readonly baseUrl: URL;
  private readonly allowedHosts: readonly string[];
  private readonly anonKey: string;
  private readonly serviceRoleKey?: string;
  private readonly userBearerToken?: string;
  private readonly fetchFn: typeof fetch;

  constructor(config: SupabasePostgrestConfig) {
    let parsedHost: string;
    try {
      parsedHost = new URL(config.supabaseUrl).hostname.toLowerCase();
    } catch {
      throw new CloudApiError(500, 'INTERNAL_ERROR');
    }
    this.allowedHosts = [parsedHost];
    this.baseUrl = validateUpstreamUrl(config.supabaseUrl, this.allowedHosts);
    this.anonKey = config.anonKey.trim();
    this.serviceRoleKey = config.serviceRoleKey?.trim() || undefined;
    this.userBearerToken = config.userBearerToken?.trim() || undefined;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private buildHeaders(useServiceRole: boolean = false): Record<string, string> {
    // Fail closed: user-scoped requests MUST carry a verified caller JWT and NEVER fall back to serviceRoleKey.
    const authToken = useServiceRole ? this.serviceRoleKey : this.userBearerToken;
    const apiKey = useServiceRole ? (this.serviceRoleKey ?? this.anonKey) : this.anonKey;
    if (!apiKey || !authToken) {
      throw new CloudApiError(useServiceRole ? 500 : 401, useServiceRole ? 'INTERNAL_ERROR' : 'AUTH_REQUIRED');
    }
    return {
      apikey: apiKey,
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  private async requestJson<T>(
    pathAndQuery: string,
    init: RequestInit,
    useServiceRole: boolean = false,
  ): Promise<T> {
    const targetUrl = validateUpstreamUrl(
      `${this.baseUrl.origin}${pathAndQuery}`,
      this.allowedHosts,
    );
    let response: Response;
    try {
      response = await this.fetchFn(targetUrl.toString(), {
        ...init,
        redirect: 'error',
        headers: {
          ...this.buildHeaders(useServiceRole),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
    } catch {
      throw new CloudApiError(502, 'INTERNAL_ERROR');
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new CloudApiError(401, 'AUTH_REQUIRED');
      }
      if (response.status === 404) {
        throw new CloudApiError(404, 'NOT_FOUND');
      }
      throw new CloudApiError(502, 'INTERNAL_ERROR');
    }
    return (await readBoundedJson(response)) as T;
  }

  async getLecture(userId: string, lectureId: string): Promise<LectureRecord | null> {
    const uid = normalizeUuid(userId);
    const rows = await this.requestJson<Array<Record<string, unknown>>>(
      `/rest/v1/lectures?user_id=eq.${encodeURIComponent(uid)}&id=eq.${encodeURIComponent(lectureId)}&deleted_at=is.null&limit=1`,
      { method: 'GET' },
    );
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row) return null;
    return {
      id: String(row['id']),
      userId: String(row['user_id']),
      courseId: String(row['course_id']),
      title: String(row['title']),
      status: String(row['status'] ?? 'RECORDING') as 'RECORDING' | 'PAUSED' | 'COMPLETED',
      startedAt: Number(row['started_at'] ?? 0),
      endedAt: row['ended_at'] === null ? null : Number(row['ended_at']),
      durationMs: Number(row['duration_ms'] ?? 0),
      audioPath: String(row['audio_path'] ?? ''),
      rebalanceEpoch: Number(row['rebalance_epoch'] ?? 0),
      updatedAt: Number(row['updated_at'] ?? 0),
      deletedAt: row['deleted_at'] === null ? null : Number(row['deleted_at']),
    };
  }

  async listBlocks(userId: string, lectureId: string): Promise<NoteBlockRecord[]> {
    const uid = normalizeUuid(userId);
    const rows = await this.requestJson<Array<Record<string, unknown>>>(
      `/rest/v1/note_blocks?user_id=eq.${encodeURIComponent(uid)}&lecture_id=eq.${encodeURIComponent(lectureId)}&order=sort_key.asc,id.asc`,
      { method: 'GET' },
    );
    if (!Array.isArray(rows)) return [];
    return rows.map((r) => ({
      id: String(r['id']),
      userId: String(r['user_id']),
      lectureId: String(r['lecture_id']),
      sortKey: String(r['sort_key']),
      type: String(r['type']) as BlockType,
      contentMd: String(r['content_md'] ?? ''),
      codeLang: r['code_lang'] === null ? null : String(r['code_lang']),
      calloutKind: r['callout_kind'] === null ? null : (String(r['callout_kind']) as CalloutKind),
      audioStartMs: Number(r['audio_start_ms'] ?? 0),
      audioEndMs: Number(r['audio_end_ms'] ?? 0),
      status: String(r['status']) as BlockStatus,
      supersededBy: r['superseded_by'] === null ? null : String(r['superseded_by']),
      revision: Number(r['revision'] ?? 1),
      updatedAt: Number(r['updated_at'] ?? 0),
    }));
  }

  async applyOp(_userId: string, op: SyncOpInput): Promise<SyncOpResult> {
    if (ENTITY_RPC_OP_KINDS.has(op.opKind)) {
      const rpcRows = await this.requestJson<Array<Record<string, unknown>>>(
        '/rest/v1/rpc/apply_entity_sync_op',
        {
          method: 'POST',
          body: JSON.stringify({
            p_client_op_id: op.clientOpId,
            p_op_kind: op.opKind,
            p_entity_id: op.entityId,
            p_payload: op.payload,
          }),
        },
      );
      const first = Array.isArray(rpcRows) ? rpcRows[0] : undefined;
      return {
        clientOpId: op.clientOpId,
        outcome: String(first?.['outcome'] ?? 'INVALID') as SyncOutcome,
        serverSeq: first?.['server_seq'] != null ? Number(first['server_seq']) : null,
        revision: null,
        conflictReason:
          first?.['conflict_reason'] != null
            ? (String(first['conflict_reason']) as SyncConflictReason)
            : null,
        needsRebalance: false,
      };
    }

    const rpcRows = await this.requestJson<Array<Record<string, unknown>>>(
      '/rest/v1/rpc/apply_sync_op',
      {
        method: 'POST',
        body: JSON.stringify({
          p_client_op_id: op.clientOpId,
          p_lecture_id: op.lectureId,
          p_op_kind: op.opKind,
          p_actor: op.actor,
          p_entity_id: op.entityId,
          p_payload: op.payload,
          p_base_revision: op.baseRevision ?? null,
        }),
      },
    );
    const first = Array.isArray(rpcRows) ? rpcRows[0] : undefined;
    return {
      clientOpId: op.clientOpId,
      outcome: String(first?.['outcome'] ?? 'INVALID') as SyncOutcome,
      serverSeq: first?.['server_seq'] != null ? Number(first['server_seq']) : null,
      revision: first?.['revision'] != null ? Number(first['revision']) : null,
      conflictReason:
        first?.['conflict_reason'] != null
          ? (String(first['conflict_reason']) as SyncConflictReason)
          : null,
      needsRebalance: first?.['needs_rebalance'] === true,
    };
  }

  async pullOps(userId: string, afterSeq: number, limit: number): Promise<PullOpsResult> {
    const uid = normalizeUuid(userId);
    const rows = await this.requestJson<Array<Record<string, unknown>>>(
      `/rest/v1/sync_ops?user_id=eq.${encodeURIComponent(uid)}&server_seq=gt.${afterSeq}&order=server_seq.asc&limit=${limit + 1}`,
      { method: 'GET' },
    );
    const list = Array.isArray(rows) ? rows : [];
    const hasMore = list.length > limit;
    const page = hasMore ? list.slice(0, limit) : list;
    const ops: SyncOpRecord[] = page.map((r) => ({
      serverSeq: Number(r['server_seq']),
      userId: String(r['user_id']),
      clientOpId: String(r['client_op_id']),
      lectureId: r['lecture_id'] === null ? '' : String(r['lecture_id']),
      entityType: String(r['entity_type']) as SyncOpRecord['entityType'],
      entityId: String(r['entity_id']),
      opKind: String(r['op_kind']) as SyncOpRecord['opKind'],
      actor: String(r['actor']) as SyncOpRecord['actor'],
      baseRevision: r['base_revision'] === null ? null : Number(r['base_revision']),
      resultingRevision: r['resulting_revision'] === null ? null : Number(r['resulting_revision']),
      rebalanceEpoch: r['rebalance_epoch'] === null ? null : Number(r['rebalance_epoch']),
      payload: (r['payload'] ?? {}) as SyncOpPayload,
      createdAt:
        typeof r['created_at'] === 'string'
          ? Date.parse(r['created_at']) || 0
          : Number(r['created_at'] ?? 0),
    }));
    const latestSeq = ops.length > 0 ? ops[ops.length - 1]!.serverSeq : afterSeq;
    return { ops, latestSeq, hasMore };
  }

  async rebalanceLecture(_userId: string, lectureId: string): Promise<RebalanceResult> {
    const rpcRows = await this.requestJson<Array<Record<string, unknown>>>(
      '/rest/v1/rpc/rebalance_lecture_sort_keys',
      {
        method: 'POST',
        body: JSON.stringify({ p_lecture_id: lectureId }),
      },
    );
    const first = Array.isArray(rpcRows) ? rpcRows[0] : undefined;
    if (!first) {
      throw new CloudApiError(404, 'NOT_FOUND');
    }
    return {
      lectureId,
      rebalanceEpoch: Number(first['rebalance_epoch'] ?? 1),
      serverSeq: Number(first['server_seq'] ?? 0),
      updatedCount: Number(first['updated_count'] ?? 0),
      keyMap: (first['key_map'] ?? {}) as Record<string, string>,
    };
  }
}
