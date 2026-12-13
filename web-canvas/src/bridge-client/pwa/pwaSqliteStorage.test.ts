import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_STUDIO_PREFERENCES, type NoteBlock } from '../hostLink';
import {
  NotebookStore,
  NOTEBOOK_SCHEMA_VERSION,
  type NotebookPersistenceDefaults,
} from '../notebookStore';
import {
  buildFts5MatchQuery,
  buildFts5SearchQuery,
  foldVietnameseD,
  PWA_FTS5_MAX_LIMIT,
  PWA_IDB_MAX_ROWS_PER_TX,
  PWA_IDB_VFS_NAME,
  PWA_OPFS_LOCK_TIMEOUT_MS,
  PWA_OPFS_VFS_NAME,
  PWA_SQLITE_SCHEMA_SQL,
  PwaSqliteNotebookPersistence,
  type LifecycleDocumentLike,
  type LifecycleWindowLike,
  type PwaSqliteVfsKind,
  type SqlRow,
  type SqlValue,
  type WebSqliteDriver,
  type WebSqliteDriverFactory,
  type WebSqliteTransaction,
} from './pwaSqliteStorage';

const DEFAULT_PERSISTENCE_DEFAULTS: NotebookPersistenceDefaults = {
  endpoint: {
    baseUrl: 'https://api.keyleaf.example',
    liveModel: 'gemini-2.5-flash',
    consolidatorModel: 'gemini-2.5-pro',
    cfAccessClientId: 'cf-client-123',
  },
  theme: 'light',
  preferences: { ...DEFAULT_STUDIO_PREFERENCES },
  secrets: { apiKey: '', cfAccessClientSecret: '' },
};

function stripVietnameseDiacritics(input: string): string {
  return foldVietnameseD(input)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

interface ExecutedStatement {
  sql: string;
  params: readonly SqlValue[];
}

class InMemoryWebSqliteDatabase {
  readonly schemaExecuted: string[] = [];
  readonly executedStatements: ExecutedStatement[] = [];
  readonly transactionRowCounts: number[] = [];

  readonly courses = new Map<string, SqlRow>();
  readonly lectures = new Map<string, SqlRow>();
  readonly blocks = new Map<string, SqlRow>();
  readonly qaTurns = new Map<string, SqlRow>();
  readonly transcriptSegments = new Map<string, SqlRow>();
  studioPreferences: SqlRow | null = null;
  endpointConfig: SqlRow | null = null;
  workspaceMeta: SqlRow | null = null;

  execStatement(sql: string, params: readonly SqlValue[] = []): void {
    this.executedStatements.push({ sql, params: [...params] });
    const normalized = sql.trim().replace(/\s+/g, ' ');
    if (
      normalized.startsWith('PRAGMA ') ||
      normalized.startsWith('CREATE TABLE') ||
      normalized.startsWith('CREATE INDEX') ||
      normalized.startsWith('CREATE VIRTUAL TABLE') ||
      normalized.startsWith('CREATE TRIGGER')
    ) {
      this.schemaExecuted.push(sql);
      return;
    }

    if (normalized.startsWith('INSERT INTO courses')) {
      const id = String(params[0]);
      this.courses.set(id, {
        id,
        title: params[1] ?? '',
        color_hex: params[2] ?? '#2563EB',
        glossary_hint: params[3] ?? '',
        created_at: params[4] ?? 0,
        updated_at: params[5] ?? 0,
      });
      return;
    }
    if (normalized.startsWith('DELETE FROM courses')) {
      this.courses.delete(String(params[0]));
      return;
    }
    if (normalized.startsWith('INSERT INTO lectures')) {
      const id = String(params[0]);
      this.lectures.set(id, {
        id,
        course_id: params[1] ?? '',
        title: params[2] ?? '',
        started_at: params[3] ?? 0,
        ended_at: params[4] ?? null,
        duration_ms: params[5] ?? 0,
        audio_path: params[6] ?? '',
        status: params[7] ?? 'COMPLETED',
        revision: params[8] ?? 1,
      });
      return;
    }
    if (normalized.startsWith('DELETE FROM lectures')) {
      this.lectures.delete(String(params[0]));
      return;
    }
    if (normalized.startsWith('INSERT INTO note_blocks')) {
      const id = String(params[0]);
      this.blocks.set(id, {
        id,
        lecture_id: params[1] ?? '',
        sort_key: params[2] ?? 'a0',
        block_type: params[3] ?? 'paragraph',
        content_md: params[4] ?? '',
        code_lang: params[5] ?? null,
        callout_kind: params[6] ?? null,
        audio_start_ms: params[7] ?? 0,
        audio_end_ms: params[8] ?? 0,
        status: params[9] ?? 'stable',
        superseded_by: params[10] ?? null,
        revision: params[11] ?? 1,
        updated_at: params[12] ?? 0,
      });
      return;
    }
    if (normalized.startsWith('DELETE FROM note_blocks')) {
      this.blocks.delete(String(params[0]));
      return;
    }
    if (normalized.startsWith('INSERT INTO qa_turns')) {
      const id = String(params[0]);
      this.qaTurns.set(id, {
        id,
        lecture_id: params[1] ?? '',
        role: params[2] ?? 'user',
        content_md: params[3] ?? '',
        created_at: params[4] ?? 0,
        citations_json: params[5] ?? null,
        applied_edit_json: params[6] ?? null,
      });
      return;
    }
    if (normalized.startsWith('DELETE FROM qa_turns')) {
      this.qaTurns.delete(String(params[0]));
      return;
    }
    if (normalized.startsWith('INSERT INTO transcript_segments')) {
      const id = String(params[0]);
      this.transcriptSegments.set(id, {
        id,
        lecture_id: params[1] ?? '',
        start_ms: params[2] ?? 0,
        end_ms: params[3] ?? 0,
        speaker: params[4] ?? null,
        text: params[5] ?? '',
        source: params[6] ?? 'live_audio',
      });
      return;
    }
    if (normalized.startsWith('DELETE FROM transcript_segments')) {
      this.transcriptSegments.delete(String(params[0]));
      return;
    }
    if (normalized.startsWith('INSERT INTO studio_preferences')) {
      this.studioPreferences = {
        summary_style: params[0] ?? 'auto',
        custom_summary_prompt: params[1] ?? '',
        final_review_depth: params[2] ?? 'standard',
        capture_pace: params[3] ?? 'balanced',
        mic_sensitivity: params[4] ?? 75,
        noise_suppression: params[5] ?? 1,
        auto_record_meetings: params[6] ?? 0,
        save_local_audio_backup: params[7] ?? 1,
      };
      return;
    }
    if (normalized.startsWith('INSERT INTO endpoint_config')) {
      this.endpointConfig = {
        theme: params[0] ?? 'light',
        base_url: params[1] ?? '',
        live_model: params[2] ?? '',
        consolidator_model: params[3] ?? '',
        cf_access_client_id: params[4] ?? '',
      };
      return;
    }
    if (normalized.startsWith('INSERT INTO workspace_meta')) {
      this.workspaceMeta = {
        schema_version: params[0] ?? NOTEBOOK_SCHEMA_VERSION,
        active_course_id: params[1] ?? null,
        active_lecture_id: params[2] ?? null,
        revision: params[3] ?? 1,
      };
    }
  }

  queryRows(sql: string, params: readonly SqlValue[] = []): SqlRow[] {
    this.executedStatements.push({ sql, params: [...params] });
    const normalized = sql.trim().replace(/\s+/g, ' ');

    if (normalized.includes('FROM courses')) {
      return [...this.courses.values()].sort(
        (a, b) => Number(a['created_at']) - Number(b['created_at']),
      );
    }
    if (normalized.includes('FROM lectures')) {
      return [...this.lectures.values()].sort(
        (a, b) => Number(b['started_at']) - Number(a['started_at']),
      );
    }
    if (normalized.includes('FROM note_blocks_fts')) {
      // Simulate FTS5 unicode61 remove_diacritics 2 + Vietnamese đ/Đ -> d/D trigger indexing
      const rawMatch = String(params[0] ?? '');
      const limit = Math.max(0, Number(params[1] ?? 40));
      const terms = [...rawMatch.matchAll(/"((?:""|[^"])+)"/g)].map((m) =>
        stripVietnameseDiacritics((m[1] ?? '').replace(/""/g, '"')),
      );
      if (terms.length === 0) return [];

      const hits: SqlRow[] = [];
      for (const blk of this.blocks.values()) {
        if (blk['status'] === 'retracted') continue;
        const contentRaw = String(blk['content_md'] ?? '');
        // Mimic trigger: content_folded = replace(replace(content_md, 'đ', 'd'), 'Đ', 'D') + remove_diacritics 2
        const indexed = stripVietnameseDiacritics(contentRaw);
        if (terms.every((t) => indexed.includes(t))) {
          const lec = this.lectures.get(String(blk['lecture_id']));
          const course = lec ? this.courses.get(String(lec['course_id'])) : undefined;
          if (!lec || !course) continue;
          hits.push({
            block_id: blk['id']!,
            lecture_id: blk['lecture_id']!,
            course_id: lec['course_id']!,
            lecture_title: lec['title']!,
            course_title: course['title']!,
            block_type: blk['block_type']!,
            snippet: contentRaw.slice(0, 120),
            audio_start_ms: blk['audio_start_ms']!,
            rank: -1.0 * (hits.length + 1),
          });
        }
      }
      return hits.slice(0, limit);
    }
    if (normalized.includes('FROM note_blocks')) {
      return [...this.blocks.values()];
    }
    if (normalized.includes('FROM qa_turns')) {
      return [...this.qaTurns.values()];
    }
    if (normalized.includes('FROM transcript_segments')) {
      return [...this.transcriptSegments.values()].sort((a, b) => {
        const lectureCmp = String(a['lecture_id']).localeCompare(String(b['lecture_id']));
        if (lectureCmp !== 0) return lectureCmp;
        const startCmp = Number(a['start_ms']) - Number(b['start_ms']);
        if (startCmp !== 0) return startCmp;
        return String(a['id']).localeCompare(String(b['id']));
      });
    }
    if (normalized.includes('FROM studio_preferences')) {
      return this.studioPreferences ? [this.studioPreferences] : [];
    }
    if (normalized.includes('FROM endpoint_config')) {
      return this.endpointConfig ? [this.endpointConfig] : [];
    }
    if (normalized.includes('FROM workspace_meta')) {
      return this.workspaceMeta ? [this.workspaceMeta] : [];
    }
    return [];
  }

  createDriver(
    vfs: PwaSqliteVfsKind,
    hooks?: { onReleaseLock?: () => void; onClose?: () => void },
  ): WebSqliteDriver {
    let open = true;
    const db = this;
    return {
      vfs,
      get isOpen() {
        return open;
      },
      async exec(sql, params) {
        if (!open) throw new Error('Driver is closed');
        db.execStatement(sql, params);
      },
      async query<TRow extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]) {
        if (!open) throw new Error('Driver is closed');
        return db.queryRows(sql, params) as TRow[];
      },
      async transaction<T>(fn: (tx: WebSqliteTransaction) => Promise<T>): Promise<T> {
        if (!open) throw new Error('Driver is closed');
        let rowsInTx = 0;
        const tx: WebSqliteTransaction = {
          async exec(sql, params) {
            rowsInTx += 1;
            db.execStatement(sql, params);
          },
          async query<TRow extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]) {
            return db.queryRows(sql, params) as TRow[];
          },
        };
        const result = await fn(tx);
        db.transactionRowCounts.push(rowsInTx);
        return result;
      },
      async releaseLock() {
        hooks?.onReleaseLock?.();
      },
      async close() {
        if (open) {
          open = false;
          hooks?.onClose?.();
        }
      },
    };
  }
}

function createFakeLifecycleTargets() {
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  let visibilityState = 'visible';

  const targetDocument: LifecycleDocumentLike & {
    setVisibility(state: string): void;
    listenerCount(type: string): number;
  } = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(type, listener) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(listener);
    },
    removeEventListener(type, listener) {
      docListeners.get(type)?.delete(listener);
    },
    setVisibility(state: string) {
      visibilityState = state;
      for (const fn of Array.from(docListeners.get('visibilitychange') ?? [])) {
        fn();
      }
    },
    listenerCount(type: string) {
      return docListeners.get(type)?.size ?? 0;
    },
  };

  const targetWindow: LifecycleWindowLike & {
    dispatchPageHide(): void;
    listenerCount(type: string): number;
  } = {
    addEventListener(type, listener) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(listener);
    },
    removeEventListener(type, listener) {
      winListeners.get(type)?.delete(listener);
    },
    dispatchPageHide() {
      for (const fn of Array.from(winListeners.get('pagehide') ?? [])) {
        fn();
      }
    },
    listenerCount(type: string) {
      return winListeners.get(type)?.size ?? 0;
    },
  };

  return { targetDocument, targetWindow };
}

describe('PWA SQLite FTS5 Storage (OPFSCoopSyncVFS -> IDBBatchAtomicVFS)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('defines canonical FTS5 tokenizer, Vietnamese đ/Đ triggers, and zero secret columns in schema', () => {
    expect(PWA_SQLITE_SCHEMA_SQL).toContain("tokenize = \"unicode61 remove_diacritics 2 tokenchars '_:#+-'\"");
    expect(PWA_SQLITE_SCHEMA_SQL).toContain("replace(replace(new.content_md, 'đ', 'd'), 'Đ', 'D')");
    expect(PWA_SQLITE_SCHEMA_SQL).toContain('note_blocks_fts_ai');
    expect(PWA_SQLITE_SCHEMA_SQL).toContain('note_blocks_fts_au');
    expect(PWA_SQLITE_SCHEMA_SQL).toContain('note_blocks_fts_ad');
    expect(PWA_SQLITE_SCHEMA_SQL.toLowerCase()).not.toContain('api_key');
    expect(PWA_SQLITE_SCHEMA_SQL.toLowerCase()).not.toContain('cf_access_client_secret');
  });

  it('escapes FTS5 operators safely, folds Vietnamese đ/Đ, and hard-caps search LIMIT at 40', () => {
    expect(foldVietnameseD('Đường đi ngắn nhất')).toBe('Dường di ngắn nhất');
    expect(buildFts5MatchQuery('   ')).toBeNull();
    expect(buildFts5MatchQuery('*** ??? ---')).toBeNull();
    expect(buildFts5MatchQuery('Đường đi OR "evil":* NOT NEAR')).toBe(
      '"Dường" "di" "OR" """evil"":*" "NOT" "NEAR"',
    );
    expect(buildFts5MatchQuery('std::vector O(n)')).toBe('"std::vector" "O(n)"');

    const capped = buildFts5SearchQuery('đường đi', 999);
    expect(capped).not.toBeNull();
    expect(capped!.sql).toContain('MATCH ?1');
    expect(capped!.sql).toContain('LIMIT ?2');
    expect(capped!.params).toEqual(['"dường" "di"', PWA_FTS5_MAX_LIMIT]);

    const lowerCapped = buildFts5SearchQuery('avl', 0);
    expect(lowerCapped!.params[1]).toBe(1);
  });

  it('uses OPFSCoopSyncVFS primary, releases lock on pagehide & visibilitychange hidden, and cleans up on close()', async () => {
    const db = new InMemoryWebSqliteDatabase();
    const { targetDocument, targetWindow } = createFakeLifecycleTargets();
    const onReleaseLock = vi.fn();
    const onClose = vi.fn();
    const openCalls: PwaSqliteVfsKind[] = [];

    const factory: WebSqliteDriverFactory = {
      async open(vfs) {
        openCalls.push(vfs);
        return db.createDriver(vfs, { onReleaseLock, onClose });
      },
    };

    const persistence = new PwaSqliteNotebookPersistence({
      driverFactory: factory,
      targetDocument,
      targetWindow,
    });

    const vfs = await persistence.init(DEFAULT_PERSISTENCE_DEFAULTS);
    expect(vfs).toBe(PWA_OPFS_VFS_NAME);
    expect(persistence.getActiveVfs()).toBe(PWA_OPFS_VFS_NAME);
    expect(openCalls).toEqual([PWA_OPFS_VFS_NAME]);
    expect(targetDocument.listenerCount('visibilitychange')).toBe(1);
    expect(targetWindow.listenerCount('pagehide')).toBe(1);

    // Trigger pagehide -> releases OPFS lock immediately
    targetWindow.dispatchPageHide();
    await vi.waitFor(() => expect(onReleaseLock).toHaveBeenCalledTimes(1));
    expect(persistence.isLockReleased()).toBe(true);

    // Tab becomes visible again -> lazily reacquires OPFS lock cleanly
    targetDocument.setVisibility('visible');
    await vi.waitFor(() => {
      expect(openCalls).toHaveLength(2);
      expect(persistence.isLockReleased()).toBe(false);
    });

    // Trigger visibilitychange hidden -> releases OPFS lock again
    targetDocument.setVisibility('hidden');
    await vi.waitFor(() => expect(onReleaseLock).toHaveBeenCalledTimes(2));
    expect(persistence.isLockReleased()).toBe(true);

    await persistence.close();
    expect(targetDocument.listenerCount('visibilitychange')).toBe(0);
    expect(targetWindow.listenerCount('pagehide')).toBe(0);
  });

  it('falls back after 2-second OPFS lock stall to chunked IDBBatchAtomicVFS (<= 50 rows/tx) and closes late OPFS handle', async () => {
    vi.useFakeTimers();
    const db = new InMemoryWebSqliteDatabase();
    const lateOpfsClose = vi.fn();
    const fallbackSpy = vi.fn();
    let resolveStalledOpfs!: (driver: WebSqliteDriver) => void;

    const factory: WebSqliteDriverFactory = {
      open(vfs) {
        if (vfs === PWA_OPFS_VFS_NAME) {
          return new Promise<WebSqliteDriver>((resolve) => {
            resolveStalledOpfs = resolve;
          });
        }
        return Promise.resolve(db.createDriver(vfs));
      },
    };

    const persistence = new PwaSqliteNotebookPersistence({
      driverFactory: factory,
      opfsLockTimeoutMs: PWA_OPFS_LOCK_TIMEOUT_MS,
      targetDocument: null,
      targetWindow: null,
      onVfsFallback: fallbackSpy,
    });

    const initPromise = persistence.init(DEFAULT_PERSISTENCE_DEFAULTS);
    // Advance exactly 2,000 ms to trigger OPFS lock-acquisition timeout fallback
    await vi.advanceTimersByTimeAsync(PWA_OPFS_LOCK_TIMEOUT_MS);
    const activeVfs = await initPromise;

    expect(activeVfs).toBe(PWA_IDB_VFS_NAME);
    expect(persistence.getActiveVfs()).toBe(PWA_IDB_VFS_NAME);
    expect(fallbackSpy).toHaveBeenCalledTimes(1);

    // Late OPFS resolution after timeout must be closed immediately so no OPFS lock leaks!
    resolveStalledOpfs(db.createDriver(PWA_OPFS_VFS_NAME, { onClose: lateOpfsClose }));
    await Promise.resolve();
    await Promise.resolve();
    expect(lateOpfsClose).toHaveBeenCalledTimes(1);

    // Write 130 blocks via NotebookStore -> MUST commit in chunked transactions <= 50 rows/tx!
    vi.useRealTimers();
    const store = new NotebookStore({
      persistence,
      defaultEndpoint: DEFAULT_PERSISTENCE_DEFAULTS.endpoint,
      clock: () => 1_700_000_000_000,
    });
    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563EB', glossaryHint: 'đường đi' });
    const lecture = store.createLecture(course.id, 'Shortest Paths');
    const manyBlocks: NoteBlock[] = [];
    for (let i = 0; i < 130; i += 1) {
      manyBlocks.push({
        id: `blk_${String(i).padStart(3, '0')}`,
        lectureId: lecture.id,
        sortKey: `a${String(i).padStart(3, '0')}`,
        type: 'paragraph',
        contentMd: `Đường đi ngắn nhất mẫu số ${i} với Dijkstra.`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: i * 1000,
        audioEndMs: (i + 1) * 1000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1_700_000_000_000 + i,
      });
    }
    db.transactionRowCounts.length = 0;
    store.setBlocks(lecture.id, manyBlocks);
    await persistence.flush();

    expect(db.transactionRowCounts.length).toBeGreaterThanOrEqual(3);
    for (const rowsInTx of db.transactionRowCounts) {
      expect(rowsInTx).toBeLessThanOrEqual(PWA_IDB_MAX_ROWS_PER_TX);
    }

    // FTS5 search with ASCII "duong di" matches Vietnamese "Đường đi" AND enforces LIMIT 40 cap!
    const hits = await persistence.searchBlocks('duong di', 200);
    expect(hits).toHaveLength(PWA_FTS5_MAX_LIMIT);
    expect(hits[0]!.snippet).toContain('Đường đi');

    await persistence.close();
  });

  it('persists non-secret config + StudioPreferences and NEVER writes raw secrets into SQLite', async () => {
    const db = new InMemoryWebSqliteDatabase();
    const factory: WebSqliteDriverFactory = {
      async open(vfs) {
        return db.createDriver(vfs);
      },
    };

    const persistence = new PwaSqliteNotebookPersistence({
      driverFactory: factory,
      targetDocument: null,
      targetWindow: null,
    });
    await persistence.init(DEFAULT_PERSISTENCE_DEFAULTS);

    const secretApiKey = 'sk-live-SUPER-SECRET-TOKEN-999';
    const secretCf = 'cf-secret-NEVER-PERSIST-888';

    const store = new NotebookStore({
      persistence,
      defaultEndpoint: DEFAULT_PERSISTENCE_DEFAULTS.endpoint,
      clock: () => 1_700_000_001_000,
    });
    store.setTheme('dark');
    store.updatePreferences({
      summaryStyle: 'study',
      micSensitivity: 82,
      noiseSuppression: true,
    });
    store.updateEndpoint(
      {
        baseUrl: 'https://cloud.keyleaf.app',
        liveModel: 'gemini-2.5-flash',
        cfAccessClientId: 'public-cf-id',
      },
      {
        apiKey: secretApiKey,
        cfAccessClientSecret: secretCf,
      },
    );
    await persistence.flush();

    // Verify secrets are active in memory during session
    expect(store.hasApiKey()).toBe(true);
    expect(store.hasCfAccess()).toBe(true);

    // Inspect EVERY single SQL statement & bind parameter ever passed to SQLite!
    const serializedSqlAndParams = JSON.stringify(db.executedStatements);
    expect(serializedSqlAndParams).not.toContain(secretApiKey);
    expect(serializedSqlAndParams).not.toContain(secretCf);
    expect(db.endpointConfig).toEqual({
      theme: 'dark',
      base_url: 'https://cloud.keyleaf.app',
      live_model: 'gemini-2.5-flash',
      consolidator_model: 'gemini-2.5-pro',
      cf_access_client_id: 'public-cf-id',
    });
    expect(db.studioPreferences).toMatchObject({
      summary_style: 'study',
      mic_sensitivity: 82,
      noise_suppression: 1,
    });

    await persistence.close();

    // Reopen fresh persistence instance on same DB -> non-secret settings survive, secrets are gone!
    const reopened = new PwaSqliteNotebookPersistence({
      driverFactory: factory,
      targetDocument: null,
      targetWindow: null,
    });
    await reopened.init(DEFAULT_PERSISTENCE_DEFAULTS);
    const reloadedStore = new NotebookStore({
      persistence: reopened,
      defaultEndpoint: DEFAULT_PERSISTENCE_DEFAULTS.endpoint,
    });
    expect(reloadedStore.getTheme()).toBe('dark');
    expect(reloadedStore.getEndpointConfig().baseUrl).toBe('https://cloud.keyleaf.app');
    expect(reloadedStore.getPreferences().summaryStyle).toBe('study');
    expect(reloadedStore.getPreferences().micSensitivity).toBe(82);
    expect(reloadedStore.hasApiKey()).toBe(false);
    expect(reloadedStore.hasCfAccess()).toBe(false);

    await reopened.close();
  });

  it('round-trips verbatim transcript lines through the transcript_segments table and deletes them with their lecture', async () => {
    const db = new InMemoryWebSqliteDatabase();
    const factory: WebSqliteDriverFactory = {
      async open(vfs) {
        return db.createDriver(vfs);
      },
    };

    const persistence = new PwaSqliteNotebookPersistence({
      driverFactory: factory,
      targetDocument: null,
      targetWindow: null,
    });
    await persistence.init(DEFAULT_PERSISTENCE_DEFAULTS);

    const store = new NotebookStore({
      persistence,
      defaultEndpoint: DEFAULT_PERSISTENCE_DEFAULTS.endpoint,
      clock: () => 1_700_000_002_000,
    });
    const course = store.saveCourse({ title: 'Vật lý đại cương', colorHex: '#4338CA' });
    const lecture = store.createLecture(course.id, 'Định luật Faraday');
    store.appendTranscriptSegment(lecture.id, {
      startMs: 5_000,
      endMs: 9_000,
      text: 'Điện từ trường lan truyền trong chân không.',
      source: 'live_audio',
    });
    store.appendTranscriptSegment(lecture.id, {
      startMs: 14_000,
      endMs: 20_000,
      speaker: 'Cô Lan',
      text: 'Suất điện động tỷ lệ với tốc độ biến thiên từ thông.',
      source: 'meet_caption',
    });
    await persistence.flush();

    expect(db.transcriptSegments.size).toBe(2);
    const stored = [...db.transcriptSegments.values()].sort(
      (a, b) => Number(a['start_ms']) - Number(b['start_ms']),
    );
    expect(stored[0]).toMatchObject({ start_ms: 5_000, source: 'live_audio', speaker: null });
    expect(stored[1]).toMatchObject({ start_ms: 14_000, speaker: 'Cô Lan' });

    await persistence.close();

    // Reload on a fresh persistence instance over the same tables
    const reopened = new PwaSqliteNotebookPersistence({
      driverFactory: factory,
      targetDocument: null,
      targetWindow: null,
    });
    await reopened.init(DEFAULT_PERSISTENCE_DEFAULTS);
    const reloadedStore = new NotebookStore({
      persistence: reopened,
      defaultEndpoint: DEFAULT_PERSISTENCE_DEFAULTS.endpoint,
    });
    const restored = reloadedStore.getTranscriptSegments(lecture.id);
    expect(restored).toHaveLength(2);
    expect(restored[1]).toMatchObject({ startMs: 14_000, speaker: 'Cô Lan' });
    expect(restored[1]!.text).toBe('Suất điện động tỷ lệ với tốc độ biến thiên từ thông.');

    // Deleting the lecture removes its spoken lines from storage
    reloadedStore.deleteLecture(lecture.id);
    await reopened.flush();
    expect(db.transcriptSegments.size).toBe(0);

    await reopened.close();
  });

  it('coalesces concurrent ensureOpenDriver calls, defers writes during releaseLock, and keeps writeQueue self-healing after a failed flush()', async () => {
    const db = new InMemoryWebSqliteDatabase();
    const { targetDocument, targetWindow } = createFakeLifecycleTargets();
    let opfsOpenCount = 0;
    let resolveResumeOpen: ((driver: WebSqliteDriver) => void) | null = null;
    let failNextTransaction = false;

    const wrapDriver = (vfs: PwaSqliteVfsKind): WebSqliteDriver => {
      const inner = db.createDriver(vfs);
      return {
        ...inner,
        get isOpen() {
          return inner.isOpen;
        },
        async transaction<T>(fn: (tx: WebSqliteTransaction) => Promise<T>): Promise<T> {
          if (failNextTransaction) {
            failNextTransaction = false;
            throw new Error('Transient SQLite I/O failure');
          }
          return inner.transaction(fn);
        },
      };
    };

    const factory: WebSqliteDriverFactory = {
      open(vfs) {
        if (vfs === PWA_OPFS_VFS_NAME) {
          opfsOpenCount += 1;
          if (opfsOpenCount === 2) {
            return new Promise<WebSqliteDriver>((resolve) => {
              resolveResumeOpen = resolve;
            });
          }
        }
        return Promise.resolve(wrapDriver(vfs));
      },
    };

    const persistence = new PwaSqliteNotebookPersistence({
      driverFactory: factory,
      targetDocument,
      targetWindow,
    });
    await persistence.init(DEFAULT_PERSISTENCE_DEFAULTS);
    expect(opfsOpenCount).toBe(1);

    const store = new NotebookStore({
      persistence,
      defaultEndpoint: DEFAULT_PERSISTENCE_DEFAULTS.endpoint,
      clock: () => 1_700_000_005_000,
    });

    // Scenario A: saveSnapshot arriving WHILE releaseLock() is awaiting in-flight writeQueue
    // MUST defer cleanly and NOT re-acquire OPFS while hidden.
    const dbA = new InMemoryWebSqliteDatabase();
    const targetsA = createFakeLifecycleTargets();
    let openCallsA = 0;
    let releaseTxGate!: () => void;
    let blockNextTx = false;
    const releaseSpyA = vi.fn();

    const persistenceA = new PwaSqliteNotebookPersistence({
      driverFactory: {
        async open(vfs) {
          openCallsA += 1;
          const inner = dbA.createDriver(vfs, { onReleaseLock: releaseSpyA });
          return {
            ...inner,
            get isOpen() {
              return inner.isOpen;
            },
            async transaction<T>(fn: (tx: WebSqliteTransaction) => Promise<T>): Promise<T> {
              if (blockNextTx) {
                blockNextTx = false;
                await new Promise<void>((r) => {
                  releaseTxGate = r;
                });
              }
              return inner.transaction(fn);
            },
          };
        },
      },
      targetDocument: targetsA.targetDocument,
      targetWindow: targetsA.targetWindow,
    });
    await persistenceA.init(DEFAULT_PERSISTENCE_DEFAULTS);
    const storeA = new NotebookStore({
      persistence: persistenceA,
      defaultEndpoint: DEFAULT_PERSISTENCE_DEFAULTS.endpoint,
    });

    blockNextTx = true;
    storeA.setTheme('dark'); // In-flight write blocked on gate
    await vi.waitFor(() => expect(typeof releaseTxGate).toBe('function'));
    const releasePromise = persistenceA.releaseLock();
    // Lock is already marked released before writeQueue finishes -> new save defers instead of re-acquiring OPFS!
    expect(persistenceA.isLockReleased()).toBe(true);
    storeA.updatePreferences({ summaryStyle: 'concise' });
    releaseTxGate();
    await releasePromise;

    expect(releaseSpyA).toHaveBeenCalledTimes(1);
    expect(openCallsA).toBe(1); // Did NOT re-open OPFS while hidden!
    expect(dbA.studioPreferences?.['summary_style']).not.toBe('concise');

    // Resuming to visible re-opens OPFS once and flushes deferred snapshot
    targetsA.targetDocument.setVisibility('visible');
    await vi.waitFor(() => expect(dbA.studioPreferences?.['summary_style']).toBe('concise'));
    expect(openCallsA).toBe(2);
    await persistenceA.close();

    // Scenario B: Concurrent visibilitychange -> visible + searchBlocks() + saveSnapshot()
    // MUST coalesce onto a single OPFS open call (zero duplicate opens / zero spurious IDB fallback).
    await persistence.releaseLock();
    targetDocument.setVisibility('visible');
    const searchPromise = persistence.searchBlocks('avl');
    store.setTheme('dark');

    await vi.waitFor(() => expect(resolveResumeOpen).not.toBeNull());
    expect(opfsOpenCount).toBe(2); // Strictly 1 open for all 3 concurrent callers!
    resolveResumeOpen!(wrapDriver(PWA_OPFS_VFS_NAME));
    await searchPromise;
    await persistence.flush();
    expect(opfsOpenCount).toBe(2);
    expect(persistence.getActiveVfs()).toBe(PWA_OPFS_VFS_NAME);

    // Scenario C: Failed deferred flush() rejects to caller, and subsequent saveSnapshot() still persists!
    await persistence.releaseLock();
    store.updatePreferences({ summaryStyle: 'meeting' }); // Deferred while OPFS lock released
    failNextTransaction = true;
    await expect(persistence.flush()).rejects.toThrow(/Transient SQLite I\/O failure/);

    // Next write must NOT be silently dropped by a poisoned writeQueue!
    store.updatePreferences({ summaryStyle: 'study' });
    await persistence.flush();
    expect(db.studioPreferences?.['summary_style']).toBe('study');

    await persistence.close();
  });
});
