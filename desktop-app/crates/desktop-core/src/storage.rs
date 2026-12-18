//! Bundled SQLite (`WAL`, `foreign_keys = ON`) persistence and FTS5 search engine
//! with Vietnamese `đ/Đ -> d/D` folding triggers, `user_locked` protection,
//! plain non-secret `studio_preferences` & `endpoint_config`, and `sync_outbox` idempotency.

use std::path::Path;

use rusqlite::{Connection, OptionalExtension, params};
use thiserror::Error;

use crate::fractional_index::FractionalIndex;
use crate::host_link::{
    AppTheme, BlockDelta, BlockStatus, BlockType, CalloutKind, CapturePace, Course,
    DEFAULT_AI_MODEL, EndpointConfig, EndpointConfigPatch, FinalReviewDepth, HostDomain,
    HostLinkError, Lecture, LectureStatus, NoteBlock, NoteSummaryStyle, SearchHit,
    StudioPreferences, StudioPreferencesPatch,
};

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("validation error: {0}")]
    Validation(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("sort key space exhausted; server rebalance required")]
    SortKeyExhausted,
}

impl From<HostLinkError> for StorageError {
    fn from(value: HostLinkError) -> Self {
        Self::Validation(value.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxOp {
    pub client_op_id: String,
    pub domain: String,
    pub op: String,
    pub payload_json: String,
    pub created_at: i64,
    pub synced_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReconcileReport {
    pub applied_count: usize,
    pub skipped_user_locked: Vec<String>,
    pub lecture_revision: u64,
}

/// Folds Vietnamese `đ/Đ` to `d/D` so FTS5 queries match both diacritic and ASCII forms.
pub fn fold_vietnamese_d(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            'đ' => out.push('d'),
            'Đ' => out.push('D'),
            other => out.push(other),
        }
    }
    out
}

/// Escapes and quotes arbitrary user search input into a safe SQLite FTS5 `MATCH` query,
/// preventing FTS5 syntax errors on quotes, operators (`OR`/`NOT`/`NEAR`), or punctuation.
pub fn build_fts5_match_query(raw_query: &str) -> Option<String> {
    let mut sanitized = String::with_capacity(raw_query.len());
    for ch in raw_query.chars() {
        if matches!(ch, '\n' | '\r' | '\t') {
            sanitized.push(' ');
        } else if !ch.is_control() {
            sanitized.push(ch);
        }
    }

    let trimmed = sanitized.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut quoted_terms = Vec::new();
    for raw_token in trimmed.split_whitespace() {
        let folded = fold_vietnamese_d(raw_token);
        if !folded.chars().any(char::is_alphanumeric) {
            continue;
        }
        let escaped = folded.replace('"', "\"\"");
        quoted_terms.push(format!("\"{escaped}\""));
    }

    if quoted_terms.is_empty() {
        None
    } else {
        Some(quoted_terms.join(" "))
    }
}

pub struct StorageSyncEngine {
    conn: Connection,
}

impl StorageSyncEngine {
    /// Opens (or creates) an on-disk SQLite database with WAL mode and FTS5 schema initialized.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, StorageError> {
        let conn = Connection::open(path)?;
        let engine = Self { conn };
        engine.init_pragmas_and_schema()?;
        Ok(engine)
    }

    /// Opens an in-memory SQLite database for deterministic tests.
    pub fn open_in_memory() -> Result<Self, StorageError> {
        let conn = Connection::open_in_memory()?;
        let engine = Self { conn };
        engine.init_pragmas_and_schema()?;
        Ok(engine)
    }

    pub fn sqlite_version(&self) -> Result<String, StorageError> {
        let version: String = self
            .conn
            .query_row("SELECT sqlite_version()", [], |row| row.get(0))?;
        Ok(version)
    }

    pub fn journal_mode(&self) -> Result<String, StorageError> {
        let mode: String = self
            .conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
        Ok(mode)
    }

    fn init_pragmas_and_schema(&self) -> Result<(), StorageError> {
        self.conn.execute_batch(
            r#"
            PRAGMA foreign_keys = ON;
            PRAGMA recursive_triggers = ON;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS courses (
                id TEXT PRIMARY KEY NOT NULL,
                title TEXT NOT NULL,
                color_hex TEXT NOT NULL,
                glossary_hint TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS lectures (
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
            );

            CREATE INDEX IF NOT EXISTS idx_lectures_course_started
                ON lectures(course_id, started_at DESC);

            CREATE TABLE IF NOT EXISTS note_blocks (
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
            );

            CREATE INDEX IF NOT EXISTS idx_note_blocks_lecture_sort
                ON note_blocks(lecture_id, sort_key, id);

            CREATE VIRTUAL TABLE IF NOT EXISTS note_blocks_fts USING fts5(
                block_id UNINDEXED,
                lecture_id UNINDEXED,
                content_raw,
                content_folded,
                tokenize = "unicode61 remove_diacritics 2 tokenchars '_:#+-'"
            );

            CREATE TRIGGER IF NOT EXISTS note_blocks_fts_ai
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
            END;

            CREATE TRIGGER IF NOT EXISTS note_blocks_fts_au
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
            END;

            CREATE TRIGGER IF NOT EXISTS note_blocks_fts_ad
            AFTER DELETE ON note_blocks
            BEGIN
                DELETE FROM note_blocks_fts WHERE block_id = old.id;
            END;

            CREATE TABLE IF NOT EXISTS studio_preferences (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                summary_style TEXT NOT NULL,
                custom_summary_prompt TEXT NOT NULL,
                final_review_depth TEXT NOT NULL,
                capture_pace TEXT NOT NULL,
                mic_sensitivity INTEGER NOT NULL CHECK (mic_sensitivity BETWEEN 0 AND 100),
                noise_suppression INTEGER NOT NULL,
                auto_record_meetings INTEGER NOT NULL,
                save_local_audio_backup INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS endpoint_config (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                theme TEXT NOT NULL CHECK (theme IN ('light', 'dark')),
                base_url TEXT NOT NULL,
                live_model TEXT NOT NULL,
                consolidator_model TEXT NOT NULL,
                cf_access_client_id TEXT NOT NULL,
                thinking_effort_mode TEXT NOT NULL DEFAULT 'model-default',
                custom_thinking_effort TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS sync_outbox (
                client_op_id TEXT PRIMARY KEY NOT NULL,
                domain TEXT NOT NULL,
                op TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                synced_at INTEGER
            );
            "#,
        )?;

        let endpoint_columns: Vec<String> = self
            .conn
            .prepare("PRAGMA table_info(endpoint_config)")?
            .query_map([], |row| row.get(1))?
            .collect::<Result<_, _>>()?;
        if !endpoint_columns
            .iter()
            .any(|column| column == "thinking_effort_mode")
        {
            self.conn.execute("ALTER TABLE endpoint_config ADD COLUMN thinking_effort_mode TEXT NOT NULL DEFAULT 'model-default'", [])?;
        }
        if !endpoint_columns
            .iter()
            .any(|column| column == "custom_thinking_effort")
        {
            self.conn.execute("ALTER TABLE endpoint_config ADD COLUMN custom_thinking_effort TEXT NOT NULL DEFAULT ''", [])?;
        }

        let default_prefs = StudioPreferences::default();
        self.conn.execute(
            r#"
            INSERT OR IGNORE INTO studio_preferences (
                id,
                summary_style,
                custom_summary_prompt,
                final_review_depth,
                capture_pace,
                mic_sensitivity,
                noise_suppression,
                auto_record_meetings,
                save_local_audio_backup
            ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            "#,
            params![
                default_prefs.summary_style.as_db_str(),
                default_prefs.custom_summary_prompt,
                default_prefs.final_review_depth.as_db_str(),
                default_prefs.capture_pace.as_db_str(),
                default_prefs.mic_sensitivity,
                i64::from(default_prefs.noise_suppression),
                i64::from(default_prefs.auto_record_meetings),
                i64::from(default_prefs.save_local_audio_backup),
            ],
        )?;

        self.conn.execute(
            r#"
            INSERT OR IGNORE INTO endpoint_config (
                id, theme, base_url, live_model, consolidator_model, cf_access_client_id
            ) VALUES (1, 'light', '', ?1, ?2, '')
            "#,
            params![DEFAULT_AI_MODEL, DEFAULT_AI_MODEL],
        )?;

        self.conn.execute(
            r#"
            UPDATE endpoint_config
            SET live_model = ?1,
                consolidator_model = ?2
            WHERE id = 1
              AND base_url = ''
              AND live_model = ''
              AND consolidator_model = ''
            "#,
            params![DEFAULT_AI_MODEL, DEFAULT_AI_MODEL],
        )?;

        Ok(())
    }

    // ========================================================================
    // Outbox Idempotency (`client_op_id` = `intentId`)
    // ========================================================================

    /// Records a local mutation in `sync_outbox` keyed by `client_op_id` (= `intentId`).
    /// Returns `true` if inserted, or `false` if this `client_op_id` was already recorded.
    pub fn record_outbox_op(
        &mut self,
        client_op_id: &str,
        domain: HostDomain,
        op: &str,
        payload_json: &str,
        created_at: i64,
    ) -> Result<bool, StorageError> {
        if client_op_id.trim().is_empty() {
            return Err(StorageError::Validation(
                "client_op_id must not be blank".to_string(),
            ));
        }
        let changed = self.conn.execute(
            r#"
            INSERT OR IGNORE INTO sync_outbox (
                client_op_id, domain, op, payload_json, created_at, synced_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, NULL)
            "#,
            params![client_op_id, domain.as_str(), op, payload_json, created_at],
        )?;
        Ok(changed > 0)
    }

    pub fn has_outbox_op(&self, client_op_id: &str) -> Result<bool, StorageError> {
        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM sync_outbox WHERE client_op_id = ?1",
                params![client_op_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(exists.is_some())
    }

    pub fn list_pending_outbox(&self) -> Result<Vec<OutboxOp>, StorageError> {
        let mut stmt = self.conn.prepare(
            r#"
            SELECT client_op_id, domain, op, payload_json, created_at, synced_at
            FROM sync_outbox
            WHERE synced_at IS NULL
            ORDER BY created_at ASC, client_op_id ASC
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(OutboxOp {
                client_op_id: row.get(0)?,
                domain: row.get(1)?,
                op: row.get(2)?,
                payload_json: row.get(3)?,
                created_at: row.get(4)?,
                synced_at: row.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    // ========================================================================
    // Courses
    // ========================================================================

    pub fn list_courses(&self) -> Result<Vec<Course>, StorageError> {
        let mut stmt = self.conn.prepare(
            r#"
            SELECT id, title, color_hex, glossary_hint, created_at, updated_at
            FROM courses
            ORDER BY created_at ASC, id ASC
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Course {
                id: row.get(0)?,
                title: row.get(1)?,
                color_hex: row.get(2)?,
                glossary_hint: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            })
        })?;
        let mut courses = Vec::new();
        for row in rows {
            courses.push(row?);
        }
        Ok(courses)
    }

    pub fn get_course(&self, course_id: &str) -> Result<Option<Course>, StorageError> {
        let course = self
            .conn
            .query_row(
                r#"
                SELECT id, title, color_hex, glossary_hint, created_at, updated_at
                FROM courses
                WHERE id = ?1
                "#,
                params![course_id],
                |row| {
                    Ok(Course {
                        id: row.get(0)?,
                        title: row.get(1)?,
                        color_hex: row.get(2)?,
                        glossary_hint: row.get(3)?,
                        created_at: row.get(4)?,
                        updated_at: row.get(5)?,
                    })
                },
            )
            .optional()?;
        Ok(course)
    }

    pub fn upsert_course(&mut self, course: &Course) -> Result<(), StorageError> {
        course.validate()?;
        self.conn.execute(
            r#"
            INSERT INTO courses (id, title, color_hex, glossary_hint, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                color_hex = excluded.color_hex,
                glossary_hint = excluded.glossary_hint,
                updated_at = excluded.updated_at
            "#,
            params![
                course.id,
                course.title,
                course.color_hex,
                course.glossary_hint,
                course.created_at,
                course.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_course(&mut self, course_id: &str) -> Result<bool, StorageError> {
        let tx = self.conn.transaction()?;
        tx.execute(
            r#"
            DELETE FROM note_blocks_fts
            WHERE lecture_id IN (SELECT id FROM lectures WHERE course_id = ?1)
            "#,
            params![course_id],
        )?;
        let changed = tx.execute("DELETE FROM courses WHERE id = ?1", params![course_id])?;
        tx.commit()?;
        Ok(changed > 0)
    }

    // ========================================================================
    // Lectures
    // ========================================================================

    pub fn list_lectures(&self, course_id: Option<&str>) -> Result<Vec<Lecture>, StorageError> {
        let mut lectures = Vec::new();
        match course_id {
            Some(cid) => {
                let mut stmt = self.conn.prepare(
                    r#"
                    SELECT id, course_id, title, started_at, ended_at, duration_ms, audio_path, status
                    FROM lectures
                    WHERE course_id = ?1
                    ORDER BY started_at DESC, id ASC
                    "#,
                )?;
                let rows = stmt.query_map(params![cid], map_lecture_row)?;
                for row in rows {
                    lectures.push(row?);
                }
            }
            None => {
                let mut stmt = self.conn.prepare(
                    r#"
                    SELECT id, course_id, title, started_at, ended_at, duration_ms, audio_path, status
                    FROM lectures
                    ORDER BY started_at DESC, id ASC
                    "#,
                )?;
                let rows = stmt.query_map([], map_lecture_row)?;
                for row in rows {
                    lectures.push(row?);
                }
            }
        }
        Ok(lectures)
    }

    pub fn get_lecture(&self, lecture_id: &str) -> Result<Option<(Lecture, u64)>, StorageError> {
        let row = self
            .conn
            .query_row(
                r#"
                SELECT id, course_id, title, started_at, ended_at, duration_ms, audio_path, status, revision
                FROM lectures
                WHERE id = ?1
                "#,
                params![lecture_id],
                |r| {
                    let lecture = map_lecture_row(r)?;
                    let rev: i64 = r.get(8)?;
                    Ok((lecture, rev.max(0) as u64))
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn upsert_lecture(&mut self, lecture: &Lecture) -> Result<(), StorageError> {
        lecture.validate()?;
        self.conn.execute(
            r#"
            INSERT INTO lectures (
                id, course_id, title, started_at, ended_at, duration_ms, audio_path, status
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(id) DO UPDATE SET
                course_id = excluded.course_id,
                title = excluded.title,
                started_at = excluded.started_at,
                ended_at = excluded.ended_at,
                duration_ms = excluded.duration_ms,
                audio_path = excluded.audio_path,
                status = excluded.status
            "#,
            params![
                lecture.id,
                lecture.course_id,
                lecture.title,
                lecture.started_at,
                lecture.ended_at,
                i64::try_from(lecture.duration_ms).unwrap_or(i64::MAX),
                lecture.audio_path,
                lecture.status.as_db_str(),
            ],
        )?;
        Ok(())
    }

    pub fn update_lecture_status(
        &mut self,
        lecture_id: &str,
        status: LectureStatus,
        ended_at: Option<i64>,
        duration_ms: u64,
    ) -> Result<bool, StorageError> {
        let changed = self.conn.execute(
            r#"
            UPDATE lectures
            SET status = ?2,
                ended_at = COALESCE(?3, ended_at),
                duration_ms = ?4
            WHERE id = ?1
            "#,
            params![
                lecture_id,
                status.as_db_str(),
                ended_at,
                i64::try_from(duration_ms).unwrap_or(i64::MAX),
            ],
        )?;
        Ok(changed > 0)
    }

    /// Converts any stale `'RECORDING'` lectures left behind by an unexpected crash or power loss
    /// into `'PAUSED'` so they can be cleanly resumed or finalized on startup.
    pub fn mark_interrupted_recordings_paused(&self) -> Result<usize, StorageError> {
        let changed = self.conn.execute(
            "UPDATE lectures SET status = 'PAUSED' WHERE status = 'RECORDING'",
            [],
        )?;
        Ok(changed)
    }

    pub fn delete_lecture(&mut self, lecture_id: &str) -> Result<bool, StorageError> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM note_blocks_fts WHERE lecture_id = ?1",
            params![lecture_id],
        )?;
        let changed = tx.execute("DELETE FROM lectures WHERE id = ?1", params![lecture_id])?;
        tx.commit()?;
        Ok(changed > 0)
    }

    pub fn rename_lecture(&mut self, lecture_id: &str, title: &str) -> Result<bool, StorageError> {
        let changed = self.conn.execute(
            "UPDATE lectures SET title = ?2 WHERE id = ?1",
            params![lecture_id, title],
        )?;
        Ok(changed > 0)
    }

    pub fn save_anchor(
        &mut self,
        lecture_id: &str,
        block_id: Option<&str>,
    ) -> Result<bool, StorageError> {
        let changed = self.conn.execute(
            "UPDATE lectures SET anchor_block_id = ?2 WHERE id = ?1",
            params![lecture_id, block_id],
        )?;
        Ok(changed > 0)
    }

    pub fn get_anchor(&self, lecture_id: &str) -> Result<Option<String>, StorageError> {
        let anchor: Option<Option<String>> = self
            .conn
            .query_row(
                "SELECT anchor_block_id FROM lectures WHERE id = ?1",
                params![lecture_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(anchor.flatten())
    }

    // ========================================================================
    // Note Blocks, Local Mutations & Remote Reconciliation (`user_locked`)
    // ========================================================================

    pub fn list_blocks(&self, lecture_id: &str) -> Result<Vec<NoteBlock>, StorageError> {
        self.read_blocks(lecture_id, false)
    }

    pub fn list_blocks_with_replacement_history(
        &self,
        lecture_id: &str,
    ) -> Result<Vec<NoteBlock>, StorageError> {
        self.read_blocks(lecture_id, true)
    }

    fn read_blocks(
        &self,
        lecture_id: &str,
        include_replacement_history: bool,
    ) -> Result<Vec<NoteBlock>, StorageError> {
        let mut stmt = self.conn.prepare(
            r#"
            SELECT
                id, lecture_id, sort_key, block_type,
                CASE WHEN status = 'retracted' THEN '' ELSE content_md END AS content_md,
                code_lang,
                callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
                revision, updated_at
            FROM note_blocks
            WHERE lecture_id = ?1
              AND (status != 'retracted' OR (?2 AND superseded_by IS NOT NULL))
            ORDER BY sort_key ASC, id ASC
            "#,
        )?;
        let rows = stmt.query_map(
            params![lecture_id, include_replacement_history],
            map_block_row,
        )?;
        let mut blocks = Vec::new();
        for row in rows {
            blocks.push(row?);
        }
        Ok(blocks)
    }

    pub fn get_block(&self, block_id: &str) -> Result<Option<NoteBlock>, StorageError> {
        let block = self
            .conn
            .query_row(
                r#"
                SELECT
                    id, lecture_id, sort_key, block_type, content_md, code_lang,
                    callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
                    revision, updated_at
                FROM note_blocks
                WHERE id = ?1
                "#,
                params![block_id],
                map_block_row,
            )
            .optional()?;
        Ok(block)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_block_local(
        &mut self,
        lecture_id: &str,
        block_id: String,
        after_block_id: Option<&str>,
        block_type: BlockType,
        content_md: String,
        code_lang: Option<String>,
        callout_kind: Option<CalloutKind>,
        audio_start_ms: u64,
        audio_end_ms: u64,
        now_ms: i64,
    ) -> Result<(NoteBlock, u64), StorageError> {
        if block_id.trim().is_empty() {
            return Err(StorageError::Validation(
                "block_id must not be blank".to_string(),
            ));
        }

        let tx = self.conn.transaction()?;
        let current_rev: i64 = tx
            .query_row(
                "SELECT revision FROM lectures WHERE id = ?1",
                params![lecture_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| StorageError::NotFound(format!("lecture '{lecture_id}' not found")))?;

        let existing_keys: Vec<(String, String)> = {
            let mut stmt = tx.prepare(
                r#"
                SELECT id, sort_key
                FROM note_blocks
                WHERE lecture_id = ?1 AND status != 'retracted'
                ORDER BY sort_key ASC, id ASC
                "#,
            )?;
            let mapped = stmt.query_map(params![lecture_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            let mut out = Vec::new();
            for item in mapped {
                out.push(item?);
            }
            out
        };

        let (prev_key, next_key) = match after_block_id.filter(|s| !s.trim().is_empty()) {
            Some(anchor_id) => {
                let idx = existing_keys
                    .iter()
                    .position(|(id, _)| id == anchor_id)
                    .ok_or_else(|| {
                        StorageError::Conflict(format!(
                            "afterBlockId '{anchor_id}' not found in lecture '{lecture_id}'"
                        ))
                    })?;
                let prev = Some(existing_keys[idx].1.as_str());
                let next = existing_keys.get(idx + 1).map(|(_, k)| k.as_str());
                (prev, next)
            }
            None => (existing_keys.last().map(|(_, k)| k.as_str()), None),
        };

        let sort_key = FractionalIndex::key_between(prev_key, next_key)
            .ok_or(StorageError::SortKeyExhausted)?;

        let next_rev = (current_rev.max(0) as u64) + 1;
        let block = NoteBlock {
            id: block_id,
            lecture_id: lecture_id.to_string(),
            sort_key,
            block_type,
            content_md,
            code_lang,
            callout_kind,
            audio_start_ms,
            audio_end_ms,
            status: BlockStatus::UserLocked,
            superseded_by: None,
            revision: next_rev,
            updated_at: now_ms,
        };
        block.validate()?;

        tx.execute(
            r#"
            INSERT INTO note_blocks (
                id, lecture_id, sort_key, block_type, content_md, code_lang,
                callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
                revision, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
            "#,
            params![
                block.id,
                block.lecture_id,
                block.sort_key,
                block.block_type.as_db_str(),
                block.content_md,
                block.code_lang,
                block.callout_kind.map(CalloutKind::as_db_str),
                i64::try_from(block.audio_start_ms).unwrap_or(i64::MAX),
                i64::try_from(block.audio_end_ms).unwrap_or(i64::MAX),
                block.status.as_db_str(),
                block.superseded_by,
                i64::try_from(block.revision).unwrap_or(i64::MAX),
                block.updated_at,
            ],
        )?;

        tx.execute(
            "UPDATE lectures SET revision = ?2 WHERE id = ?1",
            params![lecture_id, i64::try_from(next_rev).unwrap_or(i64::MAX)],
        )?;
        tx.commit()?;
        Ok((block, next_rev))
    }

    pub fn edit_block_local(
        &mut self,
        lecture_id: &str,
        block_id: &str,
        new_type: Option<BlockType>,
        content_md: String,
        code_lang_patch: Option<Option<String>>,
        now_ms: i64,
    ) -> Result<(NoteBlock, u64), StorageError> {
        let tx = self.conn.transaction()?;
        let current_rev: i64 = tx
            .query_row(
                "SELECT revision FROM lectures WHERE id = ?1",
                params![lecture_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| StorageError::NotFound(format!("lecture '{lecture_id}' not found")))?;

        let existing = tx
            .query_row(
                r#"
                SELECT
                    id, lecture_id, sort_key, block_type, content_md, code_lang,
                    callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
                    revision, updated_at
                FROM note_blocks
                WHERE id = ?1 AND lecture_id = ?2 AND status != 'retracted'
                "#,
                params![block_id, lecture_id],
                map_block_row,
            )
            .optional()?
            .ok_or_else(|| StorageError::NotFound(format!("block '{block_id}' not found")))?;

        let next_rev = (current_rev.max(0) as u64) + 1;
        let next_code_lang = match code_lang_patch {
            None => existing.code_lang,
            Some(None) => None,
            Some(Some(raw)) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("plaintext") {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            }
        };

        let updated = NoteBlock {
            id: existing.id,
            lecture_id: existing.lecture_id,
            sort_key: existing.sort_key,
            block_type: new_type.unwrap_or(existing.block_type),
            content_md,
            code_lang: next_code_lang,
            callout_kind: existing.callout_kind,
            audio_start_ms: existing.audio_start_ms,
            audio_end_ms: existing.audio_end_ms,
            status: BlockStatus::UserLocked,
            superseded_by: existing.superseded_by,
            revision: next_rev,
            updated_at: now_ms,
        };

        tx.execute(
            r#"
            UPDATE note_blocks
            SET block_type = ?3,
                content_md = ?4,
                code_lang = ?5,
                status = ?6,
                revision = ?7,
                updated_at = ?8
            WHERE id = ?1 AND lecture_id = ?2
            "#,
            params![
                updated.id,
                updated.lecture_id,
                updated.block_type.as_db_str(),
                updated.content_md,
                updated.code_lang,
                updated.status.as_db_str(),
                i64::try_from(updated.revision).unwrap_or(i64::MAX),
                updated.updated_at,
            ],
        )?;
        tx.execute(
            "UPDATE lectures SET revision = ?2 WHERE id = ?1",
            params![lecture_id, i64::try_from(next_rev).unwrap_or(i64::MAX)],
        )?;
        tx.commit()?;
        Ok((updated, next_rev))
    }

    pub fn delete_block_local(
        &mut self,
        lecture_id: &str,
        block_id: &str,
        now_ms: i64,
    ) -> Result<u64, StorageError> {
        let tx = self.conn.transaction()?;
        let current_rev: i64 = tx
            .query_row(
                "SELECT revision FROM lectures WHERE id = ?1",
                params![lecture_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| StorageError::NotFound(format!("lecture '{lecture_id}' not found")))?;

        let next_rev = (current_rev.max(0) as u64) + 1;
        let changed = tx.execute(
            r#"
            UPDATE note_blocks
            SET status = 'retracted',
                revision = ?3,
                updated_at = ?4
            WHERE id = ?1 AND lecture_id = ?2 AND status != 'retracted'
            "#,
            params![
                block_id,
                lecture_id,
                i64::try_from(next_rev).unwrap_or(i64::MAX),
                now_ms,
            ],
        )?;
        if changed == 0 {
            return Err(StorageError::NotFound(format!(
                "block '{block_id}' not found"
            )));
        }
        tx.execute(
            "UPDATE lectures SET revision = ?2 WHERE id = ?1",
            params![lecture_id, i64::try_from(next_rev).unwrap_or(i64::MAX)],
        )?;
        tx.commit()?;
        Ok(next_rev)
    }

    /// Reconciles remote or AI-generated deltas into SQLite while strictly preserving
    /// any block marked `user_locked` (NEVER overwritten, retracted, or replaced).
    pub fn reconcile_remote(
        &mut self,
        lecture_id: &str,
        deltas: &[BlockDelta],
        now_ms: i64,
    ) -> Result<ReconcileReport, StorageError> {
        let tx = self.conn.transaction()?;
        let current_rev: i64 = tx
            .query_row(
                "SELECT revision FROM lectures WHERE id = ?1",
                params![lecture_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| StorageError::NotFound(format!("lecture '{lecture_id}' not found")))?;

        let mut report = ReconcileReport {
            applied_count: 0,
            skipped_user_locked: Vec::new(),
            lecture_revision: current_rev.max(0) as u64,
        };

        for delta in deltas {
            delta.validate()?;
            match delta {
                BlockDelta::Insert { block, .. } | BlockDelta::Update { block } => {
                    if block.lecture_id != lecture_id {
                        return Err(StorageError::Validation(format!(
                            "delta block '{}' belongs to lecture '{}', expected '{lecture_id}'",
                            block.id, block.lecture_id
                        )));
                    }
                    if !FractionalIndex::is_valid_key(&block.sort_key) {
                        return Err(StorageError::Validation(format!(
                            "delta block '{}' has invalid base-62 sortKey '{}'",
                            block.id, block.sort_key
                        )));
                    }
                    match check_existing_block_owner(&tx, &block.id, lecture_id)? {
                        ExistingBlockState::ForeignLecture => {
                            return Err(StorageError::Conflict(format!(
                                "block '{}' belongs to another lecture",
                                block.id
                            )));
                        }
                        ExistingBlockState::UserLocked => {
                            report.skipped_user_locked.push(block.id.clone());
                            continue;
                        }
                        ExistingBlockState::Absent | ExistingBlockState::Mutable => {}
                    }
                    upsert_block_tx(&tx, block)?;
                    report.applied_count += 1;
                }
                BlockDelta::Retract {
                    block_id,
                    superseded_by,
                    ..
                } => {
                    match check_existing_block_owner(&tx, block_id, lecture_id)? {
                        ExistingBlockState::ForeignLecture => {
                            return Err(StorageError::Conflict(format!(
                                "block '{block_id}' belongs to another lecture"
                            )));
                        }
                        ExistingBlockState::UserLocked => {
                            report.skipped_user_locked.push(block_id.clone());
                            continue;
                        }
                        ExistingBlockState::Absent | ExistingBlockState::Mutable => {}
                    }
                    let superseded = superseded_by.as_ref().and_then(|inner| inner.as_deref());
                    let changed = tx.execute(
                        r#"
                        UPDATE note_blocks
                        SET status = 'retracted',
                            superseded_by = ?3,
                            updated_at = ?4
                        WHERE id = ?1 AND lecture_id = ?2 AND status != 'user_locked'
                        "#,
                        params![block_id, lecture_id, superseded, now_ms],
                    )?;
                    if changed > 0 {
                        report.applied_count += 1;
                    }
                }
                BlockDelta::Replace {
                    retracted_block_id,
                    replacement,
                    ..
                } => {
                    if replacement.lecture_id != lecture_id {
                        return Err(StorageError::Validation(format!(
                            "replacement block '{}' belongs to lecture '{}', expected '{lecture_id}'",
                            replacement.id, replacement.lecture_id
                        )));
                    }
                    if !FractionalIndex::is_valid_key(&replacement.sort_key) {
                        return Err(StorageError::Validation(format!(
                            "replacement block '{}' has invalid base-62 sortKey '{}'",
                            replacement.id, replacement.sort_key
                        )));
                    }
                    match check_existing_block_owner(&tx, retracted_block_id, lecture_id)? {
                        ExistingBlockState::ForeignLecture => {
                            return Err(StorageError::Conflict(format!(
                                "block '{retracted_block_id}' belongs to another lecture"
                            )));
                        }
                        ExistingBlockState::UserLocked => {
                            report.skipped_user_locked.push(retracted_block_id.clone());
                            continue;
                        }
                        ExistingBlockState::Absent | ExistingBlockState::Mutable => {}
                    }
                    match check_existing_block_owner(&tx, &replacement.id, lecture_id)? {
                        ExistingBlockState::ForeignLecture => {
                            return Err(StorageError::Conflict(format!(
                                "replacement block '{}' belongs to another lecture",
                                replacement.id
                            )));
                        }
                        ExistingBlockState::UserLocked => {
                            report.skipped_user_locked.push(replacement.id.clone());
                            continue;
                        }
                        ExistingBlockState::Absent | ExistingBlockState::Mutable => {}
                    }
                    tx.execute(
                        r#"
                        UPDATE note_blocks
                        SET status = 'retracted',
                            superseded_by = ?3,
                            updated_at = ?4
                        WHERE id = ?1 AND lecture_id = ?2 AND status != 'user_locked'
                        "#,
                        params![retracted_block_id, lecture_id, replacement.id, now_ms],
                    )?;
                    upsert_block_tx(&tx, replacement)?;
                    report.applied_count += 1;
                }
            }
        }

        if report.applied_count > 0 {
            report.lecture_revision += 1;
            tx.execute(
                "UPDATE lectures SET revision = ?2 WHERE id = ?1",
                params![
                    lecture_id,
                    i64::try_from(report.lecture_revision).unwrap_or(i64::MAX)
                ],
            )?;
        }

        tx.commit()?;
        Ok(report)
    }

    // ========================================================================
    // Full-Text Search (FTS5 + Vietnamese đ/Đ folding + safe escaping)
    // ========================================================================

    pub fn search_blocks(
        &self,
        raw_query: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>, StorageError> {
        let Some(match_query) = build_fts5_match_query(raw_query) else {
            return Ok(Vec::new());
        };
        let clamped_limit = i64::try_from(limit.clamp(1, 200)).unwrap_or(40);
        let mut stmt = self.conn.prepare(
            r#"
            SELECT
                nb.id,
                nb.lecture_id,
                l.course_id,
                l.title,
                c.title,
                nb.block_type,
                snippet(note_blocks_fts, 2, '', '', '...', 24),
                nb.audio_start_ms,
                bm25(note_blocks_fts)
            FROM note_blocks_fts
            INNER JOIN note_blocks nb ON nb.id = note_blocks_fts.block_id
            INNER JOIN lectures l ON l.id = nb.lecture_id
            INNER JOIN courses c ON c.id = l.course_id
            WHERE note_blocks_fts MATCH ?1
              AND nb.status != 'retracted'
            ORDER BY bm25(note_blocks_fts) ASC, nb.updated_at DESC
            LIMIT ?2
            "#,
        )?;
        Self::query_search_hits(&mut stmt, params![match_query, clamped_limit])
    }

    pub fn search_task_blocks(&self, limit: usize) -> Result<Vec<SearchHit>, StorageError> {
        let limit = i64::try_from(limit.clamp(1, 200)).unwrap_or(200);
        let mut stmt = self.conn.prepare(
            r#"
            SELECT nb.id, nb.lecture_id, l.course_id, l.title, c.title, nb.block_type,
                   nb.content_md, nb.audio_start_ms, 0
            FROM note_blocks nb
            INNER JOIN lectures l ON l.id = nb.lecture_id
            INNER JOIN courses c ON c.id = l.course_id
            WHERE nb.status != 'retracted'
              AND nb.block_type IN ('paragraph', 'bullet', 'callout')
              AND (nb.content_md LIKE '%[ ]%' OR nb.content_md LIKE '%[x]%'
                   OR nb.content_md LIKE '%&#91; &#93;%'
                   OR nb.content_md LIKE '%&#91;x&#93;%'
                   OR nb.content_md LIKE '%&#91;X&#93;%')
            ORDER BY nb.updated_at DESC, nb.id
            LIMIT ?1
            "#,
        )?;
        Self::query_search_hits(&mut stmt, params![limit])
    }

    fn query_search_hits(
        stmt: &mut rusqlite::Statement<'_>,
        params: impl rusqlite::Params,
    ) -> Result<Vec<SearchHit>, StorageError> {
        let rows = stmt.query_map(params, |row| {
            let block_type_str: String = row.get(5)?;
            let block_type = BlockType::from_db_str(&block_type_str).map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(
                    5,
                    rusqlite::types::Type::Text,
                    Box::new(err),
                )
            })?;
            let audio_start: i64 = row.get(7)?;
            Ok(SearchHit {
                block_id: row.get(0)?,
                lecture_id: row.get(1)?,
                course_id: row.get(2)?,
                lecture_title: row.get(3)?,
                course_title: row.get(4)?,
                block_type,
                snippet: row.get(6)?,
                audio_start_ms: audio_start.max(0) as u64,
                rank: row.get(8)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(StorageError::from)
    }

    // ========================================================================
    // Markdown Export
    // ========================================================================

    pub fn export_lecture_markdown(
        &self,
        lecture_id: &str,
    ) -> Result<(String, String), StorageError> {
        let (lecture, _) = self
            .get_lecture(lecture_id)?
            .ok_or_else(|| StorageError::NotFound(format!("lecture '{lecture_id}' not found")))?;
        let blocks = self.list_blocks(lecture_id)?;

        let mut lines = Vec::with_capacity(blocks.len() + 2);
        lines.push(format!("# {}", lecture.title));
        for block in &blocks {
            let rendered = match block.block_type {
                BlockType::H1 => format!("# {}", block.content_md),
                BlockType::H2 => format!("## {}", block.content_md),
                BlockType::H3 => format!("### {}", block.content_md),
                BlockType::Bullet => format!("- {}", block.content_md),
                BlockType::Numbered => format!("1. {}", block.content_md),
                BlockType::Callout => format!("> {}", block.content_md),
                BlockType::Code => {
                    let lang = block.code_lang.as_deref().unwrap_or("");
                    format!("```{lang}\n{}\n```", block.content_md)
                }
                BlockType::Math => format!("$$\n{}\n$$", block.content_md),
                BlockType::Divider => "---".to_string(),
                BlockType::Paragraph | BlockType::AudioBookmark => block.content_md.clone(),
            };
            lines.push(rendered);
        }
        Ok((lecture.title, lines.join("\n\n")))
    }

    // ========================================================================
    // Plain Non-Secret Preferences & Endpoint Config (Outside Secret Vault)
    // ========================================================================

    pub fn get_preferences(&self) -> Result<StudioPreferences, StorageError> {
        let prefs = self.conn.query_row(
            r#"
            SELECT
                summary_style,
                custom_summary_prompt,
                final_review_depth,
                capture_pace,
                mic_sensitivity,
                noise_suppression,
                auto_record_meetings,
                save_local_audio_backup
            FROM studio_preferences
            WHERE id = 1
            "#,
            [],
            |row| {
                let summary_style_raw: String = row.get(0)?;
                let final_review_raw: String = row.get(2)?;
                let capture_pace_raw: String = row.get(3)?;
                let summary_style =
                    NoteSummaryStyle::from_db_str(&summary_style_raw).map_err(|err| {
                        rusqlite::Error::FromSqlConversionFailure(
                            0,
                            rusqlite::types::Type::Text,
                            Box::new(err),
                        )
                    })?;
                let final_review_depth =
                    FinalReviewDepth::from_db_str(&final_review_raw).map_err(|err| {
                        rusqlite::Error::FromSqlConversionFailure(
                            2,
                            rusqlite::types::Type::Text,
                            Box::new(err),
                        )
                    })?;
                let capture_pace = CapturePace::from_db_str(&capture_pace_raw).map_err(|err| {
                    rusqlite::Error::FromSqlConversionFailure(
                        3,
                        rusqlite::types::Type::Text,
                        Box::new(err),
                    )
                })?;
                Ok(StudioPreferences {
                    summary_style,
                    custom_summary_prompt: row.get(1)?,
                    final_review_depth,
                    capture_pace,
                    mic_sensitivity: row.get(4)?,
                    noise_suppression: row.get::<_, i64>(5)? != 0,
                    auto_record_meetings: row.get::<_, i64>(6)? != 0,
                    save_local_audio_backup: row.get::<_, i64>(7)? != 0,
                })
            },
        )?;
        Ok(prefs)
    }

    pub fn update_preferences(
        &mut self,
        patch: &StudioPreferencesPatch,
    ) -> Result<StudioPreferences, StorageError> {
        let current = self.get_preferences()?;
        let next = current.apply_patch(patch)?;
        self.conn.execute(
            r#"
            UPDATE studio_preferences
            SET summary_style = ?1,
                custom_summary_prompt = ?2,
                final_review_depth = ?3,
                capture_pace = ?4,
                mic_sensitivity = ?5,
                noise_suppression = ?6,
                auto_record_meetings = ?7,
                save_local_audio_backup = ?8
            WHERE id = 1
            "#,
            params![
                next.summary_style.as_db_str(),
                next.custom_summary_prompt,
                next.final_review_depth.as_db_str(),
                next.capture_pace.as_db_str(),
                next.mic_sensitivity,
                i64::from(next.noise_suppression),
                i64::from(next.auto_record_meetings),
                i64::from(next.save_local_audio_backup),
            ],
        )?;
        Ok(next)
    }

    pub fn get_theme_and_endpoint(&self) -> Result<(AppTheme, EndpointConfig), StorageError> {
        let out = self.conn.query_row(
            r#"
            SELECT theme, base_url, live_model, consolidator_model, cf_access_client_id, thinking_effort_mode, custom_thinking_effort
            FROM endpoint_config
            WHERE id = 1
            "#,
            [],
            |row| {
                let theme_raw: String = row.get(0)?;
                let theme = AppTheme::from_db_str(&theme_raw).map_err(|err| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(err),
                    )
                })?;
                Ok((
                    theme,
                    EndpointConfig {
                        base_url: row.get(1)?,
                        live_model: row.get(2)?,
                        consolidator_model: row.get(3)?,
                        cf_access_client_id: row.get(4)?,
                        thinking_effort_mode: row.get(5)?,
                        custom_thinking_effort: row.get(6)?,
                    },
                ))
            },
        )?;
        Ok(out)
    }

    pub fn set_theme(&mut self, theme: AppTheme) -> Result<(), StorageError> {
        self.conn.execute(
            "UPDATE endpoint_config SET theme = ?1 WHERE id = 1",
            params![theme.as_db_str()],
        )?;
        Ok(())
    }

    pub fn update_endpoint_config(
        &mut self,
        patch: &EndpointConfigPatch,
    ) -> Result<EndpointConfig, StorageError> {
        let (_, current) = self.get_theme_and_endpoint()?;
        let next = current.apply_patch(patch);
        next.validate()?;
        self.conn.execute(
            r#"
            UPDATE endpoint_config
            SET base_url = ?1,
                live_model = ?2,
                consolidator_model = ?3,
                cf_access_client_id = ?4,
                thinking_effort_mode = ?5,
                custom_thinking_effort = ?6
            WHERE id = 1
            "#,
            params![
                next.base_url,
                next.live_model,
                next.consolidator_model,
                next.cf_access_client_id,
                next.thinking_effort_mode,
                next.custom_thinking_effort,
            ],
        )?;
        Ok(next)
    }
}

fn map_lecture_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Lecture> {
    let status_raw: String = row.get(7)?;
    let status = LectureStatus::from_db_str(&status_raw).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(err))
    })?;
    let duration: i64 = row.get(5)?;
    Ok(Lecture {
        id: row.get(0)?,
        course_id: row.get(1)?,
        title: row.get(2)?,
        started_at: row.get(3)?,
        ended_at: row.get(4)?,
        duration_ms: duration.max(0) as u64,
        audio_path: row.get(6)?,
        status,
    })
}

fn map_block_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteBlock> {
    let type_raw: String = row.get(3)?;
    let block_type = BlockType::from_db_str(&type_raw).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(err))
    })?;
    let callout_raw: Option<String> = row.get(6)?;
    let callout_kind = match callout_raw {
        Some(raw) => Some(CalloutKind::from_db_str(&raw).map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(err))
        })?),
        None => None,
    };
    let status_raw: String = row.get(9)?;
    let status = BlockStatus::from_db_str(&status_raw).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(9, rusqlite::types::Type::Text, Box::new(err))
    })?;
    let audio_start: i64 = row.get(7)?;
    let audio_end: i64 = row.get(8)?;
    let rev: i64 = row.get(11)?;
    Ok(NoteBlock {
        id: row.get(0)?,
        lecture_id: row.get(1)?,
        sort_key: row.get(2)?,
        block_type,
        content_md: row.get(4)?,
        code_lang: row.get(5)?,
        callout_kind,
        audio_start_ms: audio_start.max(0) as u64,
        audio_end_ms: audio_end.max(0) as u64,
        status,
        superseded_by: row.get(10)?,
        revision: rev.max(1) as u64,
        updated_at: row.get(12)?,
    })
}

enum ExistingBlockState {
    Absent,
    Mutable,
    UserLocked,
    ForeignLecture,
}

fn check_existing_block_owner(
    tx: &rusqlite::Transaction<'_>,
    block_id: &str,
    expected_lecture_id: &str,
) -> Result<ExistingBlockState, StorageError> {
    let row: Option<(String, String)> = tx
        .query_row(
            "SELECT lecture_id, status FROM note_blocks WHERE id = ?1",
            params![block_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(match row {
        None => ExistingBlockState::Absent,
        Some((owner_lecture_id, _)) if owner_lecture_id != expected_lecture_id => {
            ExistingBlockState::ForeignLecture
        }
        Some((_, status)) if status == "user_locked" => ExistingBlockState::UserLocked,
        Some(_) => ExistingBlockState::Mutable,
    })
}

fn upsert_block_tx(tx: &rusqlite::Transaction<'_>, block: &NoteBlock) -> Result<(), StorageError> {
    tx.execute(
        r#"
        INSERT INTO note_blocks (
            id, lecture_id, sort_key, block_type, content_md, code_lang,
            callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
            revision, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
        ON CONFLICT(id) DO UPDATE SET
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
            updated_at = excluded.updated_at
        WHERE note_blocks.status != 'user_locked'
          AND note_blocks.lecture_id = excluded.lecture_id
        "#,
        params![
            block.id,
            block.lecture_id,
            block.sort_key,
            block.block_type.as_db_str(),
            block.content_md,
            block.code_lang,
            block.callout_kind.map(CalloutKind::as_db_str),
            i64::try_from(block.audio_start_ms).unwrap_or(i64::MAX),
            i64::try_from(block.audio_end_ms).unwrap_or(i64::MAX),
            block.status.as_db_str(),
            block.superseded_by,
            i64::try_from(block.revision).unwrap_or(i64::MAX),
            block.updated_at,
        ],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed_course_and_lecture(engine: &mut StorageSyncEngine) {
        engine
            .upsert_course(&Course {
                id: "c_math".to_string(),
                title: "Toán rời rạc".to_string(),
                color_hex: "#2563EB".to_string(),
                glossary_hint: "Định lý, C++".to_string(),
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_000,
            })
            .expect("seed course");
        engine
            .upsert_lecture(&Lecture {
                id: "l_1".to_string(),
                course_id: "c_math".to_string(),
                title: "Tuần 1 - Định lý đồ thị".to_string(),
                started_at: 1_700_000_100_000,
                ended_at: None,
                duration_ms: 60_000,
                audio_path: "/tmp/l_1.ogg".to_string(),
                status: LectureStatus::Completed,
            })
            .expect("seed lecture");
    }

    #[test]
    fn bundled_sqlite_is_at_least_3_45_and_supports_vietnamese_fts5_and_tokenchars() {
        let mut engine = StorageSyncEngine::open_in_memory().expect("open in memory");
        let version = engine.sqlite_version().expect("sqlite version");
        let parts: Vec<u32> = version
            .split('.')
            .filter_map(|p| p.parse::<u32>().ok())
            .collect();
        assert!(
            parts.len() >= 2 && (parts[0] > 3 || (parts[0] == 3 && parts[1] >= 45)),
            "expected bundled SQLite >= 3.45, got {version}"
        );

        seed_course_and_lecture(&mut engine);
        engine
            .create_block_local(
                "l_1",
                "b_vi".to_string(),
                None,
                BlockType::Paragraph,
                "Định lý đồng dư và cấu trúc C++ với mã #tag_01:core+v2-ok.".to_string(),
                None,
                None,
                5_000,
                9_000,
                1_700_000_200_000,
            )
            .expect("create vi block");

        // ASCII query without diacritics finds Vietnamese Đ/đ text
        let ascii_hits = engine
            .search_blocks("dinh ly dong du", 20)
            .expect("ascii search");
        assert_eq!(ascii_hits.len(), 1);
        assert_eq!(ascii_hits[0].block_id, "b_vi");

        // Vietnamese diacritic query also matches
        let vi_hits = engine.search_blocks("Định lý đồng", 20).expect("vi search");
        assert_eq!(vi_hits.len(), 1);
        assert_eq!(vi_hits[0].block_id, "b_vi");

        // Tokenchars '_:#+-' preserved in unicode61
        let tech_hits = engine
            .search_blocks("C++ #tag_01:core+v2-ok", 20)
            .expect("tech search");
        assert_eq!(tech_hits.len(), 1);
        assert_eq!(tech_hits[0].block_id, "b_vi");

        // Adversarial FTS5 syntax punctuation/quotes never crashes
        let weird_hits = engine
            .search_blocks(
                r#""dinh" OR (NEAR/2 :foo*) -- 'DROP TABLE note_blocks;"#,
                20,
            )
            .expect("safe FTS5 escaping");
        assert!(weird_hits.is_empty());

        let punctuation_only = engine
            .search_blocks(r#"*** "" () :::"#, 20)
            .expect("punct only");
        assert!(punctuation_only.is_empty());

        // Retracting removes block from FTS5 index via AFTER UPDATE trigger
        engine
            .delete_block_local("l_1", "b_vi", 1_700_000_300_000)
            .expect("delete block");
        let after_delete = engine
            .search_blocks("dinh ly", 20)
            .expect("post delete search");
        assert!(after_delete.is_empty());
    }

    #[test]
    fn search_task_blocks_filters_exact_markers_types_and_retracted_rows() {
        let mut engine = StorageSyncEngine::open_in_memory().expect("open in memory");
        seed_course_and_lecture(&mut engine);
        let full_markdown = "Intro &#91; &#93; review\n- [X] Finish review";
        for (block_id, block_type, content) in [
            ("b_task", BlockType::Paragraph, full_markdown),
            ("b_escaped", BlockType::Bullet, "Review &#91;x&#93; escaped task"),
            ("b_false_numeric", BlockType::Paragraph, "Literal &#91;1&#93; is not a task"),
            ("b_false_letter", BlockType::Paragraph, "Literal &#91;a&#93; is not a task"),
            ("b_code", BlockType::Code, "- [ ] Code example"),
            ("b_removed", BlockType::Paragraph, "- [ ] Removed task"),
        ] {
            engine
                .create_block_local(
                    "l_1",
                    block_id.to_string(),
                    None,
                    block_type,
                    content.to_string(),
                    None,
                    None,
                    0,
                    0,
                    1_700_000_200_000,
                )
                .expect("create test block");
        }
        engine
            .delete_block_local("l_1", "b_removed", 1_700_000_300_000)
            .expect("retract task block");

        let hits = engine.search_task_blocks(200).expect("search task blocks");
        let mut block_ids = hits.iter().map(|hit| hit.block_id.as_str()).collect::<Vec<_>>();
        block_ids.sort_unstable();
        assert_eq!(block_ids, vec!["b_escaped", "b_task"]);
        assert_eq!(
            hits.iter().find(|hit| hit.block_id == "b_task").unwrap().snippet,
            full_markdown
        );
    }

    #[test]
    fn reconcile_remote_never_overwrites_retracts_or_replaces_user_locked_blocks() {
        let mut engine = StorageSyncEngine::open_in_memory().expect("open");
        seed_course_and_lecture(&mut engine);

        let (locked, _) = engine
            .create_block_local(
                "l_1",
                "b_locked".to_string(),
                None,
                BlockType::Paragraph,
                "My manually edited theorem.".to_string(),
                None,
                None,
                1_000,
                2_000,
                1_700_000_200_000,
            )
            .expect("create locked block");
        assert_eq!(locked.status, BlockStatus::UserLocked);

        let draft_block = NoteBlock {
            id: "b_draft".to_string(),
            lecture_id: "l_1".to_string(),
            sort_key: FractionalIndex::key_between(Some(&locked.sort_key), None).unwrap(),
            block_type: BlockType::Paragraph,
            content_md: "Initial AI draft".to_string(),
            code_lang: None,
            callout_kind: None,
            audio_start_ms: 2_000,
            audio_end_ms: 4_000,
            status: BlockStatus::Draft,
            superseded_by: None,
            revision: 1,
            updated_at: 1_700_000_210_000,
        };

        let report1 = engine
            .reconcile_remote(
                "l_1",
                &[BlockDelta::Insert {
                    block: draft_block.clone(),
                    after_block_id: Some(Some("b_locked".to_string())),
                }],
                1_700_000_220_000,
            )
            .expect("insert draft");
        assert_eq!(report1.applied_count, 1);

        // Attempt to update, retract, and replace the user_locked block + update the draft block
        let report2 = engine
            .reconcile_remote(
                "l_1",
                &[
                    BlockDelta::Update {
                        block: NoteBlock {
                            content_md: "AI tried to overwrite user edit!".to_string(),
                            status: BlockStatus::Stable,
                            revision: 99,
                            ..locked.clone()
                        },
                    },
                    BlockDelta::Retract {
                        block_id: "b_locked".to_string(),
                        reason: Some(Some("AI cleanup".to_string())),
                        superseded_by: Some(None),
                    },
                    BlockDelta::Replace {
                        retracted_block_id: "b_locked".to_string(),
                        reason: Some(Some("AI rewrite".to_string())),
                        replacement: NoteBlock {
                            id: "b_replacement".to_string(),
                            content_md: "Unwanted replacement".to_string(),
                            status: BlockStatus::Stable,
                            ..draft_block.clone()
                        },
                    },
                    BlockDelta::Update {
                        block: NoteBlock {
                            content_md: "Refined AI draft".to_string(),
                            status: BlockStatus::Stable,
                            revision: 2,
                            ..draft_block
                        },
                    },
                ],
                1_700_000_250_000,
            )
            .expect("reconcile");

        assert_eq!(report2.applied_count, 1);
        assert_eq!(
            report2.skipped_user_locked,
            vec!["b_locked", "b_locked", "b_locked"]
        );

        let blocks = engine.list_blocks("l_1").expect("list blocks");
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].id, "b_locked");
        assert_eq!(blocks[0].content_md, "My manually edited theorem.");
        assert_eq!(blocks[0].status, BlockStatus::UserLocked);
        assert_eq!(blocks[1].id, "b_draft");
        assert_eq!(blocks[1].content_md, "Refined AI draft");
        assert_eq!(blocks[1].status, BlockStatus::Stable);

        let replacement = NoteBlock {
            id: "b_new".to_string(),
            content_md: "Replacement".to_string(),
            revision: 3,
            ..blocks[1].clone()
        };
        engine
            .reconcile_remote(
                "l_1",
                &[BlockDelta::Replace {
                    retracted_block_id: "b_draft".to_string(),
                    replacement,
                    reason: None,
                }],
                1_700_000_300_000,
            )
            .expect("replace draft");
        let blocks = engine
            .list_blocks_with_replacement_history("l_1")
            .expect("read replacement history");
        let old = blocks.iter().find(|block| block.id == "b_draft").unwrap();
        assert_eq!(old.status, BlockStatus::Retracted);
        assert_eq!(old.superseded_by.as_deref(), Some("b_new"));
        assert!(old.content_md.is_empty());
        assert_eq!(engine.list_blocks("l_1").unwrap().len(), 2);
    }

    #[test]
    fn outbox_enforces_client_op_id_idempotency_and_file_db_uses_wal() {
        let dir = std::env::temp_dir().join(format!(
            "keyleaf-storage-test-{}-{}",
            std::process::id(),
            1_700_000_999_u64
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let db_path = dir.join("keyleaf.db");

        {
            let mut engine = StorageSyncEngine::open(&db_path).expect("open on-disk db");
            assert_eq!(
                engine.journal_mode().expect("journal mode").to_lowercase(),
                "wal"
            );

            assert!(
                engine
                    .record_outbox_op(
                        "op_1",
                        HostDomain::Notebook,
                        "notebook.saveCourse",
                        "{}",
                        100
                    )
                    .expect("first insert")
            );
            assert!(
                !engine
                    .record_outbox_op(
                        "op_1",
                        HostDomain::Notebook,
                        "notebook.saveCourse",
                        "{}",
                        101
                    )
                    .expect("duplicate insert ignored")
            );
            assert!(engine.has_outbox_op("op_1").expect("has op"));
            assert_eq!(engine.list_pending_outbox().expect("pending").len(), 1);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reconcile_remote_rejects_cross_lecture_overwrite_and_cascade_clears_fts() {
        let mut engine = StorageSyncEngine::open_in_memory().expect("open");
        seed_course_and_lecture(&mut engine);
        engine
            .upsert_lecture(&Lecture {
                id: "l_2".to_string(),
                course_id: "c_math".to_string(),
                title: "Tuần 2 - Đồ thị có hướng".to_string(),
                started_at: 1_700_000_200_000,
                ended_at: None,
                duration_ms: 60_000,
                audio_path: "/tmp/l_2.ogg".to_string(),
                status: LectureStatus::Completed,
            })
            .expect("seed lecture 2");

        let (blk1, _) = engine
            .create_block_local(
                "l_1",
                "b_l1_only".to_string(),
                None,
                BlockType::Paragraph,
                "Đồ thị vô hướng liên thông".to_string(),
                None,
                None,
                0,
                1_000,
                1_700_000_210_000,
            )
            .expect("create block in l_1");

        // Cross-lecture reconcile targeting b_l1_only from l_2 must fail with Conflict
        let cross_err = engine.reconcile_remote(
            "l_2",
            &[BlockDelta::Update {
                block: NoteBlock {
                    lecture_id: "l_2".to_string(),
                    content_md: "Hijacked across lectures".to_string(),
                    status: BlockStatus::Stable,
                    ..blk1.clone()
                },
            }],
            1_700_000_220_000,
        );
        assert!(matches!(cross_err, Err(StorageError::Conflict(_))));
        assert_eq!(
            engine.get_block("b_l1_only").unwrap().unwrap().content_md,
            "Đồ thị vô hướng liên thông"
        );

        // Deleting course cascades lectures, blocks, and FTS5 entries cleanly
        assert_eq!(
            engine.search_blocks("do thi vo huong", 10).unwrap().len(),
            1
        );
        assert!(engine.delete_course("c_math").unwrap());
        assert!(
            engine
                .search_blocks("do thi vo huong", 10)
                .unwrap()
                .is_empty()
        );
        assert!(engine.list_lectures(None).unwrap().is_empty());
    }

    #[test]
    fn reconcile_remote_rejects_invalid_sort_keys_so_local_inserts_cannot_be_poisoned() {
        let mut engine = StorageSyncEngine::open_in_memory().expect("open");
        seed_course_and_lecture(&mut engine);

        let make_block = |id: &str, sort_key: &str| NoteBlock {
            id: id.to_string(),
            lecture_id: "l_1".to_string(),
            sort_key: sort_key.to_string(),
            block_type: BlockType::Paragraph,
            content_md: "Poison attempt".to_string(),
            code_lang: None,
            callout_kind: None,
            audio_start_ms: 0,
            audio_end_ms: 1_000,
            status: BlockStatus::Draft,
            superseded_by: None,
            revision: 1,
            updated_at: 1_700_000_200_000,
        };

        for bad_key in ["V-1", "0", "A0", "bad key"] {
            let ins_err = engine.reconcile_remote(
                "l_1",
                &[BlockDelta::Insert {
                    block: make_block("b_bad_ins", bad_key),
                    after_block_id: None,
                }],
                1_700_000_210_000,
            );
            assert!(
                matches!(ins_err, Err(StorageError::Validation(_))),
                "Insert should reject bad sort_key '{bad_key}'"
            );

            let upd_err = engine.reconcile_remote(
                "l_1",
                &[BlockDelta::Update {
                    block: make_block("b_bad_upd", bad_key),
                }],
                1_700_000_211_000,
            );
            assert!(
                matches!(upd_err, Err(StorageError::Validation(_))),
                "Update should reject bad sort_key '{bad_key}'"
            );

            let rep_err = engine.reconcile_remote(
                "l_1",
                &[BlockDelta::Replace {
                    retracted_block_id: "b_old".to_string(),
                    reason: None,
                    replacement: make_block("b_bad_rep", bad_key),
                }],
                1_700_000_212_000,
            );
            assert!(
                matches!(rep_err, Err(StorageError::Validation(_))),
                "Replace should reject bad sort_key '{bad_key}'"
            );
        }

        // Lecture remains clean and local insertion succeeds without SortKeyExhausted
        let (created, _) = engine
            .create_block_local(
                "l_1",
                "b_clean".to_string(),
                None,
                BlockType::Paragraph,
                "Clean local note".to_string(),
                None,
                None,
                0,
                500,
                1_700_000_220_000,
            )
            .expect("local insert succeeds after rejected poison deltas");
        assert_eq!(created.sort_key, "V");
    }

    #[test]
    fn mark_interrupted_recordings_paused_converts_only_stale_recording_rows() {
        let mut engine = StorageSyncEngine::open_in_memory().expect("open");
        seed_course_and_lecture(&mut engine);
        engine
            .upsert_lecture(&Lecture {
                id: "l_stale_rec".to_string(),
                course_id: "c_math".to_string(),
                title: "Stale Recording".to_string(),
                started_at: 1_700_000_150_000,
                ended_at: None,
                duration_ms: 4_500,
                audio_path: "recordings/l_stale_rec.ogg".to_string(),
                status: LectureStatus::Recording,
            })
            .expect("seed stale recording");
        engine
            .upsert_lecture(&Lecture {
                id: "l_paused".to_string(),
                course_id: "c_math".to_string(),
                title: "Paused Session".to_string(),
                started_at: 1_700_000_200_000,
                ended_at: None,
                duration_ms: 9_000,
                audio_path: "recordings/l_paused.ogg".to_string(),
                status: LectureStatus::Paused,
            })
            .expect("seed paused");
        engine
            .upsert_lecture(&Lecture {
                id: "l_done".to_string(),
                course_id: "c_math".to_string(),
                title: "Completed Session".to_string(),
                started_at: 1_700_000_300_000,
                ended_at: Some(1_700_000_360_000),
                duration_ms: 60_000,
                audio_path: "recordings/l_done.ogg".to_string(),
                status: LectureStatus::Completed,
            })
            .expect("seed completed");

        let updated = engine
            .mark_interrupted_recordings_paused()
            .expect("mark interrupted recordings paused");
        assert_eq!(updated, 1);

        let (recovered, _) = engine.get_lecture("l_stale_rec").unwrap().unwrap();
        assert_eq!(recovered.status, LectureStatus::Paused);
        assert_eq!(recovered.ended_at, None);
        assert_eq!(recovered.duration_ms, 4_500);

        let (paused, _) = engine.get_lecture("l_paused").unwrap().unwrap();
        assert_eq!(paused.status, LectureStatus::Paused);
        assert_eq!(paused.duration_ms, 9_000);

        let (done, _) = engine.get_lecture("l_done").unwrap().unwrap();
        assert_eq!(done.status, LectureStatus::Completed);
        assert_eq!(done.ended_at, Some(1_700_000_360_000));

        // Second call is an idempotent no-op
        assert_eq!(engine.mark_interrupted_recordings_paused().unwrap(), 0);
    }

    #[test]
    fn fresh_database_seeds_default_gemini_flash_lite_model() {
        let engine = StorageSyncEngine::open_in_memory().expect("open in-memory db");
        let (theme, endpoint) = engine.get_theme_and_endpoint().expect("get endpoint");
        assert_eq!(theme, AppTheme::Light);
        assert_eq!(endpoint, EndpointConfig::default());
        assert_eq!(endpoint.live_model, "gemini-flash-lite-latest");
        assert_eq!(endpoint.consolidator_model, "gemini-flash-lite-latest");
        assert_eq!(endpoint.base_url, "");
    }

    #[test]
    fn endpoint_thinking_effort_survives_partial_update() {
        let mut engine = StorageSyncEngine::open_in_memory().expect("open db");
        engine
            .update_endpoint_config(&EndpointConfigPatch {
                thinking_effort_mode: Some("high".to_string()),
                custom_thinking_effort: Some("xhigh".to_string()),
                ..Default::default()
            })
            .expect("save thinking effort");
        engine
            .update_endpoint_config(&EndpointConfigPatch {
                base_url: Some("https://example.com/v1".to_string()),
                ..Default::default()
            })
            .expect("partial update");
        let (_, endpoint) = engine.get_theme_and_endpoint().expect("reload endpoint");
        assert_eq!(endpoint.thinking_effort_mode, "high");
        assert_eq!(endpoint.custom_thinking_effort, "xhigh");
    }

    struct TempDbFile(std::path::PathBuf);

    impl Drop for TempDbFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
            let _ = std::fs::remove_file(self.0.with_extension("sqlite3-wal"));
            let _ = std::fs::remove_file(self.0.with_extension("sqlite3-shm"));
        }
    }

    fn seed_legacy_endpoint_db(
        label: &str,
        theme: &str,
        base_url: &str,
        live_model: &str,
        consolidator_model: &str,
    ) -> TempDbFile {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "keyleaf-upgrade-{label}-{}-{nanos}.sqlite3",
            std::process::id()
        ));
        let conn = Connection::open(&path).expect("open legacy sqlite db");
        conn.execute_batch(
            r#"
            CREATE TABLE endpoint_config (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                theme TEXT NOT NULL CHECK (theme IN ('light', 'dark')),
                base_url TEXT NOT NULL,
                live_model TEXT NOT NULL,
                consolidator_model TEXT NOT NULL,
                cf_access_client_id TEXT NOT NULL
            );
            "#,
        )
        .expect("create legacy endpoint_config table");
        conn.execute(
            r#"
            INSERT INTO endpoint_config (
                id, theme, base_url, live_model, consolidator_model, cf_access_client_id
            ) VALUES (1, ?1, ?2, ?3, ?4, '')
            "#,
            params![theme, base_url, live_model, consolidator_model],
        )
        .expect("seed legacy endpoint_config row");
        drop(conn);
        TempDbFile(path)
    }

    #[test]
    fn upgrade_backfills_blank_untouched_endpoint_config_without_overwriting_custom_values() {
        // 1. Pre-existing untouched DB migrates blank models to DEFAULT_AI_MODEL while preserving theme
        let untouched = seed_legacy_endpoint_db("untouched", "dark", "", "", "");
        let upgraded = StorageSyncEngine::open(&untouched.0).expect("open untouched legacy db");
        let (theme, endpoint) = upgraded
            .get_theme_and_endpoint()
            .expect("read upgraded endpoint");
        assert_eq!(theme, AppTheme::Dark);
        assert_eq!(endpoint, EndpointConfig::default());
        drop(upgraded);

        // 2. Pre-existing DB with custom base_url preserves blank models untouched
        let custom_base =
            seed_legacy_endpoint_db("custom-base", "light", "https://api.example/v1", "", "");
        let engine_base = StorageSyncEngine::open(&custom_base.0).expect("open custom-base db");
        let (_, endpoint_base) = engine_base
            .get_theme_and_endpoint()
            .expect("read custom-base endpoint");
        assert_eq!(endpoint_base.base_url, "https://api.example/v1");
        assert_eq!(endpoint_base.live_model, "");
        assert_eq!(endpoint_base.consolidator_model, "");
        drop(engine_base);

        // 3. Pre-existing DB with custom live_model preserves user-configured models untouched
        let custom_model =
            seed_legacy_endpoint_db("custom-model", "light", "", "custom-live-v1", "");
        let engine_model = StorageSyncEngine::open(&custom_model.0).expect("open custom-model db");
        let (_, endpoint_model) = engine_model
            .get_theme_and_endpoint()
            .expect("read custom-model endpoint");
        assert_eq!(endpoint_model.live_model, "custom-live-v1");
        assert_eq!(endpoint_model.consolidator_model, "");
    }
}
