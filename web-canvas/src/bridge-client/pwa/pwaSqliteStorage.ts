import {
  DEFAULT_STUDIO_PREFERENCES,
  type AppTheme,
  type BlockStatus,
  type BlockType,
  type CalloutKind,
  type Course,
  type EndpointConfig,
  type Lecture,
  type LectureStatus,
  type NoteBlock,
  type QaAppliedEditSummary,
  type QaCitation,
  type QaTurn,
  type SearchHit,
  type StudioPreferences,
} from '../hostLink';
import {
  BASE62_SORT_KEY_SCHEMA_VERSION,
  NOTEBOOK_SCHEMA_VERSION,
  migrateBlocksToBase62,
  normalizeStudioPreferences,
  normalizeTranscriptsByLecture,
  type NotebookPersistedSnapshot,
  type NotebookPersistenceAdapter,
  type NotebookPersistenceDefaults,
  type NotebookPersistenceLoadResult,
  type NotebookStoredSecrets,
  type TranscriptSegmentsByLecture,
} from '../notebookStore';

export const PWA_SQLITE_DB_NAME = 'keyleaf_notebook_v1.sqlite3';
export const PWA_OPFS_VFS_NAME = 'OPFSCoopSyncVFS';
export const PWA_IDB_VFS_NAME = 'IDBBatchAtomicVFS';
export const PWA_OPFS_LOCK_TIMEOUT_MS = 2_000;
export const PWA_IDB_MAX_ROWS_PER_TX = 50;
export const PWA_FTS5_MAX_LIMIT = 40;
export const PWA_FTS5_MAX_QUERY_LENGTH = 512;
export const PWA_FTS5_MAX_TOKENS = 24;

export type PwaSqliteVfsKind = typeof PWA_OPFS_VFS_NAME | typeof PWA_IDB_VFS_NAME;

export type SqlValue = string | number | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export interface ParameterizedSqlQuery {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

export interface WebSqliteDriver {
  readonly vfs: PwaSqliteVfsKind;
  readonly isOpen: boolean;
  exec(sql: string, params?: readonly SqlValue[]): Promise<void>;
  query<TRow extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<TRow[]>;
  transaction<T>(fn: (tx: WebSqliteTransaction) => Promise<T>): Promise<T>;
  releaseLock?(): Promise<void>;
  close(): Promise<void>;
}

export interface WebSqliteTransaction {
  exec(sql: string, params?: readonly SqlValue[]): Promise<void>;
  query<TRow extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<TRow[]>;
}

export interface WebSqliteDriverFactory {
  open(vfs: PwaSqliteVfsKind, dbName: string): Promise<WebSqliteDriver>;
}

/**
 * Canonical Keyleaf SQLite FTS5 schema matching `desktop-core/src/storage.rs`.
 * Explicitly stores ZERO raw secrets (`apiKey` and `cfAccessClientSecret` are never persisted).
 */
export const PWA_SQLITE_SCHEMA_STATEMENTS: readonly string[] = Object.freeze([
  'PRAGMA foreign_keys = ON;',
  'PRAGMA recursive_triggers = ON;',
  `CREATE TABLE IF NOT EXISTS courses (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    color_hex TEXT NOT NULL,
    glossary_hint TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS lectures (
    id TEXT PRIMARY KEY NOT NULL,
    course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    audio_path TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('RECORDING', 'PAUSED', 'COMPLETED')),
    revision INTEGER NOT NULL DEFAULT 0,
    anchor_block_id TEXT
  );`,
  `CREATE INDEX IF NOT EXISTS idx_lectures_course_started
    ON lectures(course_id, started_at DESC);`,
  `CREATE TABLE IF NOT EXISTS note_blocks (
    id TEXT PRIMARY KEY NOT NULL,
    lecture_id TEXT NOT NULL REFERENCES lectures(id) ON DELETE CASCADE,
    sort_key TEXT NOT NULL,
    block_type TEXT NOT NULL,
    content_md TEXT NOT NULL,
    code_lang TEXT,
    callout_kind TEXT,
    audio_start_ms INTEGER NOT NULL DEFAULT 0,
    audio_end_ms INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('draft', 'stable', 'retracted', 'user_locked')),
    superseded_by TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );`,
  `CREATE INDEX IF NOT EXISTS idx_note_blocks_lecture_sort
    ON note_blocks(lecture_id, sort_key, id);`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS note_blocks_fts USING fts5(
    block_id UNINDEXED,
    lecture_id UNINDEXED,
    content_raw,
    content_folded,
    tokenize = "unicode61 remove_diacritics 2 tokenchars '_:#+-'"
  );`,
  `CREATE TRIGGER IF NOT EXISTS note_blocks_fts_ai
  AFTER INSERT ON note_blocks
  WHEN new.status != 'retracted'
  BEGIN
    INSERT INTO note_blocks_fts(block_id, lecture_id, content_raw, content_folded)
    VALUES (
      new.id,
      new.lecture_id,
      new.content_md,
      replace(replace(new.content_md, 'đ', 'd'), 'Đ', 'D')
    );
  END;`,
  `CREATE TRIGGER IF NOT EXISTS note_blocks_fts_au
  AFTER UPDATE ON note_blocks
  BEGIN
    DELETE FROM note_blocks_fts WHERE block_id = old.id;
    INSERT INTO note_blocks_fts(block_id, lecture_id, content_raw, content_folded)
    SELECT
      new.id,
      new.lecture_id,
      new.content_md,
      replace(replace(new.content_md, 'đ', 'd'), 'Đ', 'D')
    WHERE new.status != 'retracted';
  END;`,
  `CREATE TRIGGER IF NOT EXISTS note_blocks_fts_ad
  AFTER DELETE ON note_blocks
  BEGIN
    DELETE FROM note_blocks_fts WHERE block_id = old.id;
  END;`,
  `CREATE TABLE IF NOT EXISTS qa_turns (
    id TEXT PRIMARY KEY NOT NULL,
    lecture_id TEXT NOT NULL REFERENCES lectures(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content_md TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    citations_json TEXT,
    applied_edit_json TEXT
  );`,
  `CREATE INDEX IF NOT EXISTS idx_qa_turns_lecture_created
    ON qa_turns(lecture_id, created_at ASC, id ASC);`,
  `CREATE TABLE IF NOT EXISTS transcript_segments (
    id TEXT PRIMARY KEY NOT NULL,
    lecture_id TEXT NOT NULL REFERENCES lectures(id) ON DELETE CASCADE,
    start_ms INTEGER NOT NULL CHECK (start_ms >= 0),
    end_ms INTEGER NOT NULL CHECK (end_ms >= start_ms),
    speaker TEXT,
    text TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('live_audio', 'meet_caption')),
    line_id TEXT
  );`,
  `CREATE INDEX IF NOT EXISTS idx_transcript_segments_lecture_start
    ON transcript_segments(lecture_id, start_ms ASC, id ASC);`,
  `CREATE TABLE IF NOT EXISTS studio_preferences (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    summary_style TEXT NOT NULL,
    custom_summary_prompt TEXT NOT NULL,
    final_review_depth TEXT NOT NULL,
    capture_pace TEXT NOT NULL,
    mic_sensitivity INTEGER NOT NULL CHECK (mic_sensitivity BETWEEN 0 AND 100),
    noise_suppression INTEGER NOT NULL,
    auto_record_meetings INTEGER NOT NULL,
    save_local_audio_backup INTEGER NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS endpoint_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    theme TEXT NOT NULL CHECK (theme IN ('light', 'dark')),
    base_url TEXT NOT NULL,
    live_model TEXT NOT NULL,
    consolidator_model TEXT NOT NULL,
    cf_access_client_id TEXT NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS workspace_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    active_course_id TEXT,
    active_lecture_id TEXT,
    revision INTEGER NOT NULL DEFAULT 1
  );`,
  `CREATE TABLE IF NOT EXISTS sync_outbox (
    client_op_id TEXT PRIMARY KEY NOT NULL,
    domain TEXT NOT NULL,
    op TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    synced_at INTEGER
  );`,
]);

export const PWA_SQLITE_SCHEMA_SQL = PWA_SQLITE_SCHEMA_STATEMENTS.join('\n\n');

/**
 * Folds Vietnamese `đ/Đ` to `d/D` so FTS5 queries match both diacritic and ASCII forms.
 */
export function foldVietnameseD(input: string): string {
  return input.replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

/**
 * Escapes and quotes arbitrary user search input into a safe SQLite FTS5 `MATCH` query.
 * Prevents FTS5 operator injection (`OR`, `NOT`, `NEAR`, column filters, `*`) and syntax errors.
 */
export function buildFts5MatchQuery(rawQuery: string): string | null {
  if (typeof rawQuery !== 'string') return null;
  const bounded = rawQuery.slice(0, PWA_FTS5_MAX_QUERY_LENGTH);
  const sanitized = bounded
    .replace(/[\n\r\t]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!sanitized) return null;

  const quotedTerms: string[] = [];
  for (const rawToken of sanitized.split(/\s+/)) {
    if (quotedTerms.length >= PWA_FTS5_MAX_TOKENS) break;
    const folded = foldVietnameseD(rawToken);
    if (!/[\p{L}\p{N}]/u.test(folded)) continue;
    const escaped = folded.replace(/"/g, '""');
    quotedTerms.push(`"${escaped}"`);
  }

  return quotedTerms.length > 0 ? quotedTerms.join(' ') : null;
}

export function buildParameterizedQuery(
  sql: string,
  params: readonly SqlValue[] = [],
): ParameterizedSqlQuery {
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    throw new Error('SQL statement must not be empty');
  }
  const validated: SqlValue[] = [];
  for (const value of params) {
    if (value === null || typeof value === 'string' || value instanceof Uint8Array) {
      validated.push(value);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      validated.push(value);
    } else {
      throw new TypeError('Unsupported SQL bind parameter value');
    }
  }
  return { sql, params: validated };
}

export function buildFts5SearchQuery(
  rawQuery: string,
  requestedLimit: number = PWA_FTS5_MAX_LIMIT,
): ParameterizedSqlQuery | null {
  const matchQuery = buildFts5MatchQuery(rawQuery);
  if (!matchQuery) return null;
  const safeLimit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(PWA_FTS5_MAX_LIMIT, Math.trunc(requestedLimit)))
    : PWA_FTS5_MAX_LIMIT;

  return buildParameterizedQuery(
    `SELECT
      nb.id AS block_id,
      nb.lecture_id AS lecture_id,
      l.course_id AS course_id,
      l.title AS lecture_title,
      c.title AS course_title,
      nb.block_type AS block_type,
      snippet(note_blocks_fts, 2, '', '', '...', 24) AS snippet,
      nb.audio_start_ms AS audio_start_ms,
      bm25(note_blocks_fts) AS rank
    FROM note_blocks_fts
    INNER JOIN note_blocks nb ON nb.id = note_blocks_fts.block_id
    INNER JOIN lectures l ON l.id = nb.lecture_id
    INNER JOIN courses c ON c.id = l.course_id
    WHERE note_blocks_fts MATCH ?1
      AND nb.status != 'retracted'
    ORDER BY bm25(note_blocks_fts) ASC, nb.updated_at DESC
    LIMIT ?2`,
    [matchQuery, safeLimit],
  );
}

export interface LifecycleDocumentLike {
  readonly visibilityState?: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface LifecycleWindowLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface PwaSqliteNotebookPersistenceOptions {
  driverFactory: WebSqliteDriverFactory;
  dbName?: string;
  opfsLockTimeoutMs?: number;
  idbMaxRowsPerTx?: number;
  targetDocument?: LifecycleDocumentLike | null;
  targetWindow?: LifecycleWindowLike | null;
  onVfsFallback?: (reason: unknown) => void;
}

interface RowOperation {
  sql: string;
  params: readonly SqlValue[];
}

function createEmptySnapshot(defaults: NotebookPersistenceDefaults): NotebookPersistedSnapshot {
  return {
    schemaVersion: NOTEBOOK_SCHEMA_VERSION,
    courses: [],
    lectures: [],
    blocksByLecture: {},
    qaByLecture: {},
    transcriptsByLecture: {},
    activeCourseId: null,
    activeLectureId: null,
    theme: defaults.theme,
    endpoint: {
      baseUrl: defaults.endpoint.baseUrl,
      liveModel: defaults.endpoint.liveModel,
      consolidatorModel: defaults.endpoint.consolidatorModel,
      cfAccessClientId: defaults.endpoint.cfAccessClientId,
    },
    preferences: normalizeStudioPreferences(defaults.preferences, DEFAULT_STUDIO_PREFERENCES),
    vaultStatus: 'ok',
    revision: 1,
  };
}

function cloneNonSecretSnapshot(snapshot: NotebookPersistedSnapshot): NotebookPersistedSnapshot {
  const blocksByLecture: Record<string, NoteBlock[]> = {};
  for (const [lectureId, blocks] of Object.entries(snapshot.blocksByLecture)) {
    blocksByLecture[lectureId] = blocks.map((b) => ({ ...b }));
  }
  const qaByLecture: Record<string, QaTurn[]> = {};
  for (const [lectureId, turns] of Object.entries(snapshot.qaByLecture)) {
    qaByLecture[lectureId] = turns.map((t) => ({
      ...t,
      citations: t.citations ? t.citations.map((c) => ({ ...c })) : undefined,
      appliedEdit: t.appliedEdit ? { ...t.appliedEdit } : t.appliedEdit,
    }));
  }
  // Explicitly pick ONLY non-secret endpoint fields so secrets can never leak into SQLite.
  const cleanEndpoint: EndpointConfig = {
    baseUrl: snapshot.endpoint.baseUrl,
    liveModel: snapshot.endpoint.liveModel,
    consolidatorModel: snapshot.endpoint.consolidatorModel,
    cfAccessClientId: snapshot.endpoint.cfAccessClientId,
  };
  const transcriptsByLecture: TranscriptSegmentsByLecture = {};
  for (const [lectureId, lines] of Object.entries(snapshot.transcriptsByLecture ?? {})) {
    transcriptsByLecture[lectureId] = lines.map((line) => ({ ...line }));
  }
  return {
    schemaVersion: snapshot.schemaVersion,
    courses: snapshot.courses.map((c) => ({ ...c })),
    lectures: snapshot.lectures.map((l) => ({ ...l })),
    blocksByLecture,
    qaByLecture,
    transcriptsByLecture,
    activeCourseId: snapshot.activeCourseId,
    activeLectureId: snapshot.activeLectureId,
    theme: snapshot.theme === 'dark' ? 'dark' : 'light',
    endpoint: cleanEndpoint,
    preferences: normalizeStudioPreferences(snapshot.preferences, DEFAULT_STUDIO_PREFERENCES),
    vaultStatus: snapshot.vaultStatus === 'corrupted' ? 'corrupted' : 'ok',
    revision: snapshot.revision,
  };
}

function parseJsonSafe<T>(raw: SqlValue | undefined): T | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function toStringVal(val: SqlValue | undefined, fallback = ''): string {
  return typeof val === 'string' ? val : fallback;
}

function toNullableStringVal(val: SqlValue | undefined): string | null {
  return typeof val === 'string' ? val : null;
}

function toNumberVal(val: SqlValue | undefined, fallback = 0): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function toNullableNumberVal(val: SqlValue | undefined): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function toBoolVal(val: SqlValue | undefined, fallback: boolean): boolean {
  if (typeof val === 'number') return val !== 0;
  return fallback;
}

async function openWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onLateResolve: (lateValue: T) => void,
): Promise<T> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`OPFS lock acquisition timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    promise.then(
      (value) => {
        if (timer !== undefined) clearTimeout(timer);
        if (timedOut) {
          onLateResolve(value);
          return;
        }
        resolve(value);
      },
      (err) => {
        if (timer !== undefined) clearTimeout(timer);
        if (timedOut) return;
        reject(err);
      },
    );
  });
}

/**
 * Production PWA SQLite persistence adapter implementing `NotebookPersistenceAdapter`.
 * - Primary VFS: `OPFSCoopSyncVFS` with automatic `visibilitychange` / `pagehide` lock release.
 * - Fallback VFS: `IDBBatchAtomicVFS` when OPFS fails or lock acquisition exceeds 2 seconds,
 *   committing writes strictly in bounded transactions (`<= 50` rows/tx) and capping FTS5 queries at `LIMIT 40`.
 * - Security invariant: ZERO raw secrets are ever written to SQLite; BYOK secrets stay strictly volatile in memory.
 */
export class PwaSqliteNotebookPersistence implements NotebookPersistenceAdapter {
  private readonly driverFactory: WebSqliteDriverFactory;
  private readonly dbName: string;
  private readonly opfsLockTimeoutMs: number;
  private readonly idbMaxRowsPerTx: number;
  private readonly targetDocument: LifecycleDocumentLike | null;
  private readonly targetWindow: LifecycleWindowLike | null;
  private readonly onVfsFallback?: (reason: unknown) => void;

  private driver: WebSqliteDriver | null = null;
  private activeVfs: PwaSqliteVfsKind | null = null;
  private cachedSnapshot: NotebookPersistedSnapshot | null = null;
  private memorySecrets: NotebookStoredSecrets = { apiKey: '', cfAccessClientSecret: '' };
  private needsSaveSnapshotAfterLoad = false;
  private pendingDeferredSnapshot: NotebookPersistedSnapshot | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private openDriverPromise: Promise<WebSqliteDriver> | null = null;
  private openGeneration = 0;
  private lockReleased = false;
  private reacquiring = false;
  private closed = false;
  private lifecycleAttached = false;

  private knownCourseIds = new Set<string>();
  private knownLectureIds = new Set<string>();
  private knownBlockIds = new Set<string>();
  private knownQaIds = new Set<string>();
  private knownTranscriptIds = new Set<string>();

  constructor(options: PwaSqliteNotebookPersistenceOptions) {
    this.driverFactory = options.driverFactory;
    this.dbName = options.dbName ?? PWA_SQLITE_DB_NAME;
    const rawTimeout = options.opfsLockTimeoutMs;
    this.opfsLockTimeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
        ? Math.max(10, Math.trunc(rawTimeout))
        : PWA_OPFS_LOCK_TIMEOUT_MS;
    const rawMaxRows = options.idbMaxRowsPerTx;
    this.idbMaxRowsPerTx =
      typeof rawMaxRows === 'number' && Number.isFinite(rawMaxRows)
        ? Math.max(1, Math.min(PWA_IDB_MAX_ROWS_PER_TX, Math.trunc(rawMaxRows)))
        : PWA_IDB_MAX_ROWS_PER_TX;
    this.targetDocument =
      options.targetDocument !== undefined
        ? options.targetDocument
        : typeof document !== 'undefined'
          ? (document as unknown as LifecycleDocumentLike)
          : null;
    this.targetWindow =
      options.targetWindow !== undefined
        ? options.targetWindow
        : typeof window !== 'undefined'
          ? (window as unknown as LifecycleWindowLike)
          : null;
    this.onVfsFallback = options.onVfsFallback;
  }

  getActiveVfs(): PwaSqliteVfsKind | null {
    return this.activeVfs;
  }

  isLockReleased(): boolean {
    return this.lockReleased;
  }

  /**
   * Opens SQLite (`OPFSCoopSyncVFS` primary with 2s timeout -> `IDBBatchAtomicVFS` fallback),
   * installs canonical FTS5 schema & Vietnamese triggers, attaches `visibilitychange`/`pagehide`
   * lock-release hooks, and hydrates the initial non-secret snapshot.
   */
  async init(defaults?: NotebookPersistenceDefaults): Promise<PwaSqliteVfsKind> {
    this.closed = false;
    this.lockReleased = false;
    const driver = await this.ensureOpenDriver();
    this.attachLifecycleHandlers();
    if (defaults) {
      await this.hydrateCacheFromDriver(defaults);
    }
    return driver.vfs;
  }

  /**
   * Synchronous `NotebookPersistenceAdapter.load` serving the hydrated SQLite snapshot.
   * Secrets are never read from SQLite; volatile memory secrets or defaults are returned.
   */
  load(defaults: NotebookPersistenceDefaults): NotebookPersistenceLoadResult {
    const snapshot = this.cachedSnapshot
      ? cloneNonSecretSnapshot(this.cachedSnapshot)
      : createEmptySnapshot(defaults);
    if (!this.cachedSnapshot) {
      this.cachedSnapshot = cloneNonSecretSnapshot(snapshot);
    }
    const secrets: NotebookStoredSecrets = {
      apiKey: this.memorySecrets.apiKey || defaults.secrets.apiKey,
      cfAccessClientSecret:
        this.memorySecrets.cfAccessClientSecret || defaults.secrets.cfAccessClientSecret,
    };
    this.memorySecrets = { ...secrets };
    const needsSaveSnapshot = this.needsSaveSnapshotAfterLoad;
    this.needsSaveSnapshotAfterLoad = false;
    return {
      snapshot,
      secrets: { ...secrets },
      needsSaveSnapshot,
    };
  }

  /**
   * Synchronous `NotebookPersistenceAdapter.saveSnapshot` updating local cache immediately
   * and scheduling serialized, bounded SQLite persistence (strictly non-secret fields).
   */
  saveSnapshot(snapshot: NotebookPersistedSnapshot): void {
    const clean = cloneNonSecretSnapshot(snapshot);
    this.cachedSnapshot = clean;
    if (this.closed) return;
    if (this.lockReleased && this.activeVfs === PWA_OPFS_VFS_NAME) {
      // Defer OPFS write while page is hidden/pagehide-released so we never re-grab the lock in background.
      this.pendingDeferredSnapshot = clean;
      return;
    }
    this.pendingDeferredSnapshot = null;
    void this.enqueueWrite(() => this.persistSnapshotToSqlite(clean)).catch(() => {
      // Swallow background write errors on sync fire-and-forget path; writeQueue remains self-healing.
    });
  }

  /**
   * `NotebookPersistenceAdapter.saveSecrets`: holds BYOK secrets strictly in volatile memory.
   * ZERO secret bytes are ever written to SQLite, OPFS, IndexedDB, or localStorage.
   */
  saveSecrets(secrets: NotebookStoredSecrets): void {
    this.memorySecrets = {
      apiKey: secrets.apiKey,
      cfAccessClientSecret: secrets.cfAccessClientSecret,
    };
  }

  /**
   * Awaits all pending serialized SQLite writes and throws if an explicit flush fails.
   */
  async flush(): Promise<void> {
    if (this.pendingDeferredSnapshot && !this.closed) {
      const deferred = this.pendingDeferredSnapshot;
      this.pendingDeferredSnapshot = null;
      this.reacquiring = true;
      await this.enqueueWrite(() => this.persistSnapshotToSqlite(deferred, true));
      return;
    }
    await this.writeQueue;
  }

  /**
   * Executes a parameterized FTS5 search with Vietnamese `đ/Đ -> d/D` folding and hard `LIMIT 40` cap.
   */
  async searchBlocks(
    rawQuery: string,
    limit: number = PWA_FTS5_MAX_LIMIT,
  ): Promise<SearchHit[]> {
    const stmt = buildFts5SearchQuery(rawQuery, limit);
    if (!stmt) return [];
    await this.writeQueue;
    if (this.lockReleased && !this.closed) {
      this.reacquiring = true;
    }
    const driver = await this.ensureOpenDriver();
    const rows = await driver.query(stmt.sql, stmt.params);
    return rows.slice(0, PWA_FTS5_MAX_LIMIT).map((row) => ({
      blockId: toStringVal(row['block_id']),
      lectureId: toStringVal(row['lecture_id']),
      courseId: toStringVal(row['course_id']),
      lectureTitle: toStringVal(row['lecture_title']),
      courseTitle: toStringVal(row['course_title']),
      blockType: toStringVal(row['block_type'], 'paragraph') as BlockType,
      snippet: toStringVal(row['snippet']),
      audioStartMs: Math.max(0, toNumberVal(row['audio_start_ms'], 0)),
      rank: toNumberVal(row['rank'], 0),
    }));
  }

  /**
   * Releases the exclusive `OPFSCoopSyncVFS` file lock cleanly (invoked automatically on `pagehide`
   * and when `document.visibilityState === 'hidden'`).
   */
  async releaseLock(): Promise<void> {
    // Mark released and invalidate any in-flight open BEFORE awaiting writeQueue so concurrent writes defer.
    this.lockReleased = true;
    this.reacquiring = false;
    this.openGeneration += 1;
    this.openDriverPromise = null;

    await this.writeQueue;
    if (!this.lockReleased || this.reacquiring || this.closed) {
      return;
    }
    const active = this.driver;
    if (!active || !active.isOpen) {
      return;
    }
    this.driver = null;
    if (typeof active.releaseLock === 'function') {
      await active.releaseLock();
    } else {
      await active.close();
    }
  }

  /**
   * Detaches lifecycle handlers, flushes pending writes, closes the SQLite driver,
   * and wipes volatile in-memory secrets.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lockReleased = true;
    this.reacquiring = false;
    this.openGeneration += 1;
    this.openDriverPromise = null;
    this.pendingDeferredSnapshot = null;
    this.detachLifecycleHandlers();
    this.memorySecrets = { apiKey: '', cfAccessClientSecret: '' };
    await this.writeQueue;
    const active = this.driver;
    this.driver = null;
    if (active && active.isOpen) {
      await active.close();
    }
  }

  private readonly handleVisibilityChange = (): void => {
    if (this.closed) return;
    if (this.targetDocument?.visibilityState === 'hidden') {
      if (this.activeVfs === PWA_OPFS_VFS_NAME) {
        void this.releaseLock();
      }
    } else if (this.targetDocument?.visibilityState === 'visible' && this.lockReleased) {
      this.reacquiring = true;
      void this.ensureOpenDriver()
        .then(() => this.flush())
        .catch(() => undefined);
    }
  };

  private readonly handlePageHide = (): void => {
    if (this.closed) return;
    if (this.activeVfs === PWA_OPFS_VFS_NAME) {
      void this.releaseLock();
    }
  };

  private attachLifecycleHandlers(): void {
    if (this.lifecycleAttached) return;
    this.lifecycleAttached = true;
    this.targetDocument?.addEventListener('visibilitychange', this.handleVisibilityChange);
    this.targetWindow?.addEventListener('pagehide', this.handlePageHide);
  }

  private detachLifecycleHandlers(): void {
    if (!this.lifecycleAttached) return;
    this.lifecycleAttached = false;
    this.targetDocument?.removeEventListener('visibilitychange', this.handleVisibilityChange);
    this.targetWindow?.removeEventListener('pagehide', this.handlePageHide);
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const run = this.writeQueue.then(task);
    // Keep stored queue resolved so one failed write never poisons or drops subsequent writes.
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  private async acquireDriver(gen: number): Promise<WebSqliteDriver> {
    let candidate: WebSqliteDriver;
    try {
      candidate = await openWithTimeout(
        this.driverFactory.open(PWA_OPFS_VFS_NAME, this.dbName),
        this.opfsLockTimeoutMs,
        (lateDriver) => {
          void lateDriver.close().catch(() => undefined);
        },
      );
    } catch (err) {
      if (this.closed || this.openGeneration !== gen) {
        throw new Error('SQLite driver acquisition superseded');
      }
      this.onVfsFallback?.(err);
      candidate = await this.driverFactory.open(PWA_IDB_VFS_NAME, this.dbName);
    }

    if (
      this.closed ||
      this.openGeneration !== gen ||
      (!this.reacquiring && this.lockReleased && candidate.vfs === PWA_OPFS_VFS_NAME)
    ) {
      await candidate.close().catch(() => undefined);
      throw new Error('SQLite driver acquisition cancelled during lock release or close');
    }

    try {
      await this.initializeSchema(candidate);
    } catch (err) {
      await candidate.close().catch(() => undefined);
      throw err;
    }

    if (
      this.closed ||
      this.openGeneration !== gen ||
      (!this.reacquiring && this.lockReleased && candidate.vfs === PWA_OPFS_VFS_NAME)
    ) {
      await candidate.close().catch(() => undefined);
      throw new Error('SQLite driver acquisition cancelled during lock release or close');
    }

    this.driver = candidate;
    this.activeVfs = candidate.vfs;
    this.lockReleased = false;
    this.reacquiring = false;
    return candidate;
  }

  private ensureOpenDriver(): Promise<WebSqliteDriver> {
    if (this.closed) {
      return Promise.reject(new Error('PwaSqliteNotebookPersistence is closed'));
    }
    if (this.driver && this.driver.isOpen && !this.lockReleased) {
      return Promise.resolve(this.driver);
    }
    if (this.openDriverPromise) {
      return this.openDriverPromise;
    }

    const gen = ++this.openGeneration;
    const pending = (async () => {
      if (this.driver && this.driver.isOpen) {
        const prev = this.driver;
        this.driver = null;
        await prev.close().catch(() => undefined);
      }
      return this.acquireDriver(gen);
    })();

    const tracked = pending.finally(() => {
      if (this.openDriverPromise === tracked) {
        this.openDriverPromise = null;
      }
    });
    this.openDriverPromise = tracked;
    return tracked;
  }

  private async initializeSchema(driver: WebSqliteDriver): Promise<void> {
    for (const stmt of PWA_SQLITE_SCHEMA_STATEMENTS) {
      await driver.exec(stmt);
    }
    // CREATE TABLE IF NOT EXISTS leaves an older table untouched, so a database
    // created before caption ids were stored needs the column added.
    await this.ensureTranscriptLineIdColumn(driver);
  }

  private async ensureTranscriptLineIdColumn(driver: WebSqliteDriver): Promise<void> {
    try {
      const columns = await driver.query('PRAGMA table_info(transcript_segments)');
      const hasLineId = columns.some((row) => toStringVal(row['name']) === 'line_id');
      if (!hasLineId) {
        await driver.exec('ALTER TABLE transcript_segments ADD COLUMN line_id TEXT');
      }
    } catch {
      // A driver without PRAGMA support still works with the fresh schema; an
      // older table then simply keeps storing lines without a caption id.
    }
  }

  private async hydrateCacheFromDriver(defaults: NotebookPersistenceDefaults): Promise<void> {
    const driver = await this.ensureOpenDriver();

    const courseRows = await driver.query(
      'SELECT id, title, color_hex, glossary_hint, created_at, updated_at FROM courses ORDER BY created_at ASC, id ASC',
    );
    const courses: Course[] = courseRows.map((r) => ({
      id: toStringVal(r['id']),
      title: toStringVal(r['title']),
      colorHex: toStringVal(r['color_hex'], '#2563EB'),
      glossaryHint: toStringVal(r['glossary_hint'], ''),
      createdAt: toNumberVal(r['created_at'], 0),
      updatedAt: toNumberVal(r['updated_at'], 0),
    }));

    const lectureRows = await driver.query(
      'SELECT id, course_id, title, started_at, ended_at, duration_ms, audio_path, status FROM lectures ORDER BY started_at DESC, id ASC',
    );
    const lectures: Lecture[] = lectureRows.map((r) => {
      const rawStatus = toStringVal(r['status'], 'COMPLETED') as LectureStatus;
      return {
        id: toStringVal(r['id']),
        courseId: toStringVal(r['course_id']),
        title: toStringVal(r['title']),
        startedAt: toNumberVal(r['started_at'], 0),
        endedAt: toNullableNumberVal(r['ended_at']),
        durationMs: Math.max(0, toNumberVal(r['duration_ms'], 0)),
        audioPath: toStringVal(r['audio_path'], ''),
        status: rawStatus === 'RECORDING' ? 'PAUSED' : rawStatus,
      };
    });

    const blockRows = await driver.query(
      `SELECT id, lecture_id, sort_key, block_type, content_md, code_lang, callout_kind,
              audio_start_ms, audio_end_ms, status, superseded_by, revision, updated_at
       FROM note_blocks
       ORDER BY lecture_id ASC, sort_key ASC, id ASC`,
    );
    const rawBlocksByLecture: Record<string, NoteBlock[]> = {};
    for (const r of blockRows) {
      const lectureId = toStringVal(r['lecture_id']);
      if (!rawBlocksByLecture[lectureId]) rawBlocksByLecture[lectureId] = [];
      rawBlocksByLecture[lectureId]!.push({
        id: toStringVal(r['id']),
        lectureId,
        sortKey: toStringVal(r['sort_key']),
        type: toStringVal(r['block_type'], 'paragraph') as BlockType,
        contentMd: toStringVal(r['content_md']),
        codeLang: toNullableStringVal(r['code_lang']),
        calloutKind: toNullableStringVal(r['callout_kind']) as CalloutKind | null,
        audioStartMs: Math.max(0, toNumberVal(r['audio_start_ms'], 0)),
        audioEndMs: Math.max(0, toNumberVal(r['audio_end_ms'], 0)),
        status: toStringVal(r['status'], 'stable') as BlockStatus,
        supersededBy: toNullableStringVal(r['superseded_by']),
        revision: Math.max(1, toNumberVal(r['revision'], 1)),
        updatedAt: toNumberVal(r['updated_at'], 0),
      });
    }

    const qaRows = await driver.query(
      'SELECT id, lecture_id, role, content_md, created_at, citations_json, applied_edit_json FROM qa_turns ORDER BY created_at ASC, id ASC',
    );
    const qaByLecture: Record<string, QaTurn[]> = {};
    for (const r of qaRows) {
      const lectureId = toStringVal(r['lecture_id']);
      if (!qaByLecture[lectureId]) qaByLecture[lectureId] = [];
      qaByLecture[lectureId]!.push({
        id: toStringVal(r['id']),
        lectureId,
        role: toStringVal(r['role'], 'user') === 'assistant' ? 'assistant' : 'user',
        contentMd: toStringVal(r['content_md']),
        createdAt: toNumberVal(r['created_at'], 0),
        citations: parseJsonSafe<QaCitation[]>(r['citations_json']),
        appliedEdit: parseJsonSafe<QaAppliedEditSummary | null>(r['applied_edit_json']) ?? null,
      });
    }

    const transcriptRows = await driver.query(
      'SELECT id, lecture_id, start_ms, end_ms, speaker, text, source, line_id FROM transcript_segments ORDER BY lecture_id ASC, start_ms ASC, id ASC',
    );
    const rawTranscriptsByLecture: TranscriptSegmentsByLecture = {};
    for (const r of transcriptRows) {
      const lectureId = toStringVal(r['lecture_id']);
      if (!lectureId) continue;
      if (!rawTranscriptsByLecture[lectureId]) rawTranscriptsByLecture[lectureId] = [];
      rawTranscriptsByLecture[lectureId]!.push({
        id: toStringVal(r['id']),
        startMs: Math.max(0, toNumberVal(r['start_ms'], 0)),
        endMs: Math.max(0, toNumberVal(r['end_ms'], 0)),
        speaker: toNullableStringVal(r['speaker']),
        text: toStringVal(r['text']),
        source: toStringVal(r['source'], 'live_audio') === 'meet_caption' ? 'meet_caption' : 'live_audio',
        lineId: toNullableStringVal(r['line_id']),
      });
    }
    const transcriptsByLecture = normalizeTranscriptsByLecture(rawTranscriptsByLecture);

    const prefRows = await driver.query(
      `SELECT summary_style, custom_summary_prompt, final_review_depth, capture_pace,
              mic_sensitivity, noise_suppression, auto_record_meetings, save_local_audio_backup
       FROM studio_preferences WHERE id = 1`,
    );
    const prefRow = prefRows[0];
    const preferences: StudioPreferences = prefRow
      ? normalizeStudioPreferences(
          {
            summaryStyle: toStringVal(prefRow['summary_style']) as StudioPreferences['summaryStyle'],
            customSummaryPrompt: toStringVal(prefRow['custom_summary_prompt']),
            finalReviewDepth: toStringVal(
              prefRow['final_review_depth'],
            ) as StudioPreferences['finalReviewDepth'],
            capturePace: toStringVal(prefRow['capture_pace']) as StudioPreferences['capturePace'],
            micSensitivity: toNumberVal(prefRow['mic_sensitivity'], defaults.preferences.micSensitivity),
            noiseSuppression: toBoolVal(prefRow['noise_suppression'], defaults.preferences.noiseSuppression),
            autoRecordMeetings: toBoolVal(
              prefRow['auto_record_meetings'],
              defaults.preferences.autoRecordMeetings,
            ),
            saveLocalAudioBackup: toBoolVal(
              prefRow['save_local_audio_backup'],
              defaults.preferences.saveLocalAudioBackup,
            ),
          },
          defaults.preferences,
        )
      : normalizeStudioPreferences(defaults.preferences, DEFAULT_STUDIO_PREFERENCES);

    const endpointRows = await driver.query(
      'SELECT theme, base_url, live_model, consolidator_model, cf_access_client_id FROM endpoint_config WHERE id = 1',
    );
    const epRow = endpointRows[0];
    const theme: AppTheme =
      epRow && toStringVal(epRow['theme']) === 'dark'
        ? 'dark'
        : epRow && toStringVal(epRow['theme']) === 'light'
          ? 'light'
          : defaults.theme;
    const endpoint: EndpointConfig = epRow
      ? {
          baseUrl: toStringVal(epRow['base_url'], defaults.endpoint.baseUrl),
          liveModel: toStringVal(epRow['live_model'], defaults.endpoint.liveModel),
          consolidatorModel: toStringVal(
            epRow['consolidator_model'],
            defaults.endpoint.consolidatorModel,
          ),
          cfAccessClientId: toStringVal(
            epRow['cf_access_client_id'],
            defaults.endpoint.cfAccessClientId,
          ),
        }
      : { ...defaults.endpoint };

    const metaRows = await driver.query(
      'SELECT schema_version, active_course_id, active_lecture_id, revision FROM workspace_meta WHERE id = 1',
    );
    const metaRow = metaRows[0];
    const storedVersion = metaRow ? toNumberVal(metaRow['schema_version'], NOTEBOOK_SCHEMA_VERSION) : NOTEBOOK_SCHEMA_VERSION;
    const needsMigration = storedVersion < NOTEBOOK_SCHEMA_VERSION;
    const needsSortKeyMigration = storedVersion < BASE62_SORT_KEY_SCHEMA_VERSION;
    const blocksByLecture = needsSortKeyMigration
      ? migrateBlocksToBase62(rawBlocksByLecture)
      : rawBlocksByLecture;

    this.knownCourseIds = new Set(courses.map((c) => c.id));
    this.knownLectureIds = new Set(lectures.map((l) => l.id));
    this.knownBlockIds = new Set(Object.values(blocksByLecture).flat().map((b) => b.id));
    this.knownQaIds = new Set(Object.values(qaByLecture).flat().map((q) => q.id));
    this.knownTranscriptIds = new Set(
      Object.values(transcriptsByLecture).flat().map((t) => t.id),
    );
    this.needsSaveSnapshotAfterLoad = needsMigration;

    this.cachedSnapshot = {
      schemaVersion: NOTEBOOK_SCHEMA_VERSION,
      courses,
      lectures,
      blocksByLecture,
      qaByLecture,
      transcriptsByLecture,
      activeCourseId: metaRow ? toNullableStringVal(metaRow['active_course_id']) : courses[0]?.id ?? null,
      activeLectureId: metaRow ? toNullableStringVal(metaRow['active_lecture_id']) : null,
      theme,
      endpoint,
      preferences,
      vaultStatus: 'ok',
      revision: metaRow ? Math.max(1, toNumberVal(metaRow['revision'], 1)) : 1,
    };
  }

  private buildSnapshotOperations(snapshot: NotebookPersistedSnapshot): {
    operations: RowOperation[];
    nextCourseIds: Set<string>;
    nextLectureIds: Set<string>;
    nextBlockIds: Set<string>;
    nextQaIds: Set<string>;
    nextTranscriptIds: Set<string>;
  } {
    const operations: RowOperation[] = [];
    const nextCourseIds = new Set(snapshot.courses.map((c) => c.id));
    const nextLectureIds = new Set(snapshot.lectures.map((l) => l.id));
    const allBlocks = Object.values(snapshot.blocksByLecture).flat();
    const nextBlockIds = new Set(allBlocks.map((b) => b.id));
    const allQa = Object.values(snapshot.qaByLecture).flat();
    const nextQaIds = new Set(allQa.map((q) => q.id));
    const allTranscripts = Object.values(snapshot.transcriptsByLecture ?? {}).flat();
    const nextTranscriptIds = new Set(allTranscripts.map((t) => t.id));

    // Delete removed children before parents to respect foreign_keys = ON
    for (const oldTranscriptId of this.knownTranscriptIds) {
      if (!nextTranscriptIds.has(oldTranscriptId)) {
        operations.push(
          buildParameterizedQuery('DELETE FROM transcript_segments WHERE id = ?1', [oldTranscriptId]),
        );
      }
    }
    for (const oldQaId of this.knownQaIds) {
      if (!nextQaIds.has(oldQaId)) {
        operations.push(buildParameterizedQuery('DELETE FROM qa_turns WHERE id = ?1', [oldQaId]));
      }
    }
    for (const oldBlockId of this.knownBlockIds) {
      if (!nextBlockIds.has(oldBlockId)) {
        operations.push(
          buildParameterizedQuery('DELETE FROM note_blocks WHERE id = ?1', [oldBlockId]),
        );
      }
    }
    for (const oldLectureId of this.knownLectureIds) {
      if (!nextLectureIds.has(oldLectureId)) {
        operations.push(
          buildParameterizedQuery('DELETE FROM lectures WHERE id = ?1', [oldLectureId]),
        );
      }
    }
    for (const oldCourseId of this.knownCourseIds) {
      if (!nextCourseIds.has(oldCourseId)) {
        operations.push(
          buildParameterizedQuery('DELETE FROM courses WHERE id = ?1', [oldCourseId]),
        );
      }
    }

    // Upsert parents before children
    for (const c of snapshot.courses) {
      operations.push(
        buildParameterizedQuery(
          `INSERT INTO courses (id, title, color_hex, glossary_hint, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             color_hex = excluded.color_hex,
             glossary_hint = excluded.glossary_hint,
             updated_at = excluded.updated_at`,
          [c.id, c.title, c.colorHex, c.glossaryHint, c.createdAt, c.updatedAt],
        ),
      );
    }

    for (const l of snapshot.lectures) {
      operations.push(
        buildParameterizedQuery(
          `INSERT INTO lectures (id, course_id, title, started_at, ended_at, duration_ms, audio_path, status, revision)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
           ON CONFLICT(id) DO UPDATE SET
             course_id = excluded.course_id,
             title = excluded.title,
             started_at = excluded.started_at,
             ended_at = excluded.ended_at,
             duration_ms = excluded.duration_ms,
             audio_path = excluded.audio_path,
             status = excluded.status,
             revision = excluded.revision`,
          [
            l.id,
            l.courseId,
            l.title,
            l.startedAt,
            l.endedAt,
            l.durationMs,
            l.audioPath,
            l.status,
            snapshot.revision,
          ],
        ),
      );
    }

    for (const b of allBlocks) {
      operations.push(
        buildParameterizedQuery(
          `INSERT INTO note_blocks (
             id, lecture_id, sort_key, block_type, content_md, code_lang, callout_kind,
             audio_start_ms, audio_end_ms, status, superseded_by, revision, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
           ON CONFLICT(id) DO UPDATE SET
             lecture_id = excluded.lecture_id,
             sort_key = excluded.sort_key,
             block_type = excluded.block_type,
             content_md = excluded.content_md,
             code_lang = excluded.code_lang,
             callout_kind = excluded.callout_kind,
             audio_start_ms = excluded.audio_start_ms,
             audio_end_ms = excluded.audio_end_ms,
             status = excluded.status,
             superseded_by = excluded.superseded_by,
             revision = excluded.revision,
             updated_at = excluded.updated_at`,
          [
            b.id,
            b.lectureId,
            b.sortKey,
            b.type,
            b.contentMd,
            b.codeLang,
            b.calloutKind,
            b.audioStartMs,
            b.audioEndMs,
            b.status,
            b.supersededBy,
            b.revision,
            b.updatedAt,
          ],
        ),
      );
    }

    for (const q of allQa) {
      operations.push(
        buildParameterizedQuery(
          `INSERT INTO qa_turns (id, lecture_id, role, content_md, created_at, citations_json, applied_edit_json)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(id) DO UPDATE SET
             role = excluded.role,
             content_md = excluded.content_md,
             created_at = excluded.created_at,
             citations_json = excluded.citations_json,
             applied_edit_json = excluded.applied_edit_json`,
          [
            q.id,
            q.lectureId,
            q.role,
            q.contentMd,
            q.createdAt,
            q.citations ? JSON.stringify(q.citations) : null,
            q.appliedEdit ? JSON.stringify(q.appliedEdit) : null,
          ],
        ),
      );
    }

    for (const [lectureId, lines] of Object.entries(snapshot.transcriptsByLecture ?? {})) {
      for (const transcript of lines) {
        operations.push(
          buildParameterizedQuery(
            `INSERT INTO transcript_segments (id, lecture_id, start_ms, end_ms, speaker, text, source, line_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
               lecture_id = excluded.lecture_id,
               start_ms = excluded.start_ms,
               end_ms = excluded.end_ms,
               speaker = excluded.speaker,
               text = excluded.text,
               source = excluded.source,
               line_id = excluded.line_id`,
            [
              transcript.id,
              lectureId,
              transcript.startMs,
              transcript.endMs,
              transcript.speaker,
              transcript.text,
              transcript.source,
              transcript.lineId ?? null,
            ],
          ),
        );
      }
    }

    const prefs = snapshot.preferences;
    operations.push(
      buildParameterizedQuery(
        `INSERT INTO studio_preferences (
           id, summary_style, custom_summary_prompt, final_review_depth, capture_pace,
           mic_sensitivity, noise_suppression, auto_record_meetings, save_local_audio_backup
         ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           summary_style = excluded.summary_style,
           custom_summary_prompt = excluded.custom_summary_prompt,
           final_review_depth = excluded.final_review_depth,
           capture_pace = excluded.capture_pace,
           mic_sensitivity = excluded.mic_sensitivity,
           noise_suppression = excluded.noise_suppression,
           auto_record_meetings = excluded.auto_record_meetings,
           save_local_audio_backup = excluded.save_local_audio_backup`,
        [
          prefs.summaryStyle,
          prefs.customSummaryPrompt,
          prefs.finalReviewDepth,
          prefs.capturePace,
          prefs.micSensitivity,
          prefs.noiseSuppression ? 1 : 0,
          prefs.autoRecordMeetings ? 1 : 0,
          prefs.saveLocalAudioBackup ? 1 : 0,
        ],
      ),
    );

    // Strictly non-secret endpoint config only (apiKey and cfAccessClientSecret NEVER touch SQLite).
    operations.push(
      buildParameterizedQuery(
        `INSERT INTO endpoint_config (
           id, theme, base_url, live_model, consolidator_model, cf_access_client_id
         ) VALUES (1, ?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
           theme = excluded.theme,
           base_url = excluded.base_url,
           live_model = excluded.live_model,
           consolidator_model = excluded.consolidator_model,
           cf_access_client_id = excluded.cf_access_client_id`,
        [
          snapshot.theme,
          snapshot.endpoint.baseUrl,
          snapshot.endpoint.liveModel,
          snapshot.endpoint.consolidatorModel,
          snapshot.endpoint.cfAccessClientId,
        ],
      ),
    );

    operations.push(
      buildParameterizedQuery(
        `INSERT INTO workspace_meta (id, schema_version, active_course_id, active_lecture_id, revision)
         VALUES (1, ?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET
           schema_version = excluded.schema_version,
           active_course_id = excluded.active_course_id,
           active_lecture_id = excluded.active_lecture_id,
           revision = excluded.revision`,
        [snapshot.schemaVersion, snapshot.activeCourseId, snapshot.activeLectureId, snapshot.revision],
      ),
    );

    return { operations, nextCourseIds, nextLectureIds, nextBlockIds, nextQaIds, nextTranscriptIds };
  }

  private async persistSnapshotToSqlite(
    snapshot: NotebookPersistedSnapshot,
    allowReacquire = false,
  ): Promise<void> {
    if (this.closed) return;
    if (!allowReacquire && this.lockReleased && !this.reacquiring && this.activeVfs === PWA_OPFS_VFS_NAME) {
      this.pendingDeferredSnapshot = snapshot;
      return;
    }
    const driver = await this.ensureOpenDriver();
    const { operations, nextCourseIds, nextLectureIds, nextBlockIds, nextQaIds, nextTranscriptIds } =
      this.buildSnapshotOperations(snapshot);

    if (driver.vfs === PWA_IDB_VFS_NAME) {
      // Strictly chunk IDBBatchAtomicVFS writes to <= 50 rows per transaction.
      for (let i = 0; i < operations.length; i += this.idbMaxRowsPerTx) {
        const batch = operations.slice(i, i + this.idbMaxRowsPerTx);
        await driver.transaction(async (tx) => {
          for (const op of batch) {
            await tx.exec(op.sql, op.params);
          }
        });
      }
    } else {
      await driver.transaction(async (tx) => {
        for (const op of operations) {
          await tx.exec(op.sql, op.params);
        }
      });
    }

    this.knownCourseIds = nextCourseIds;
    this.knownLectureIds = nextLectureIds;
    this.knownBlockIds = nextBlockIds;
    this.knownQaIds = nextQaIds;
    this.knownTranscriptIds = nextTranscriptIds;
  }
}
