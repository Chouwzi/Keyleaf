//! Canonical 4-frame `HostLink` v2 wire types and strict validator matching
//! `contracts/seam/{host-link,notebook,capture,playback,vault}.schema.json`
//! and `contracts/golden-vectors/host-link-v2.json`.

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use thiserror::Error;

pub const MAX_CUSTOM_SUMMARY_PROMPT_CHARS: usize = 600;
pub const MIN_MIC_SENSITIVITY: i32 = 0;
pub const MAX_MIC_SENSITIVITY: i32 = 100;

#[derive(Debug, Error)]
pub enum HostLinkError {
    #[error("JSON parse or serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("validation error: {0}")]
    Validation(String),
    #[error("unknown HostLink frame kind: {0}")]
    UnknownFrame(String),
    #[error("unsupported or mismatched domain/op pair: domain={domain}, op={op}")]
    UnknownDomainOp { domain: String, op: String },
}

fn ensure_non_blank(field: &str, value: &str) -> Result<(), HostLinkError> {
    if value.trim().is_empty() {
        return Err(HostLinkError::Validation(format!(
            "{field} must be a non-empty string"
        )));
    }
    Ok(())
}

fn ensure_finite(field: &str, value: f64) -> Result<(), HostLinkError> {
    if !value.is_finite() {
        return Err(HostLinkError::Validation(format!(
            "{field} must be a finite number"
        )));
    }
    Ok(())
}

fn ensure_positive_finite(field: &str, value: f64) -> Result<(), HostLinkError> {
    if !value.is_finite() || value <= 0.0 {
        return Err(HostLinkError::Validation(format!(
            "{field} must be a finite number greater than 0"
        )));
    }
    Ok(())
}

fn ensure_unit_interval(field: &str, value: f64) -> Result<(), HostLinkError> {
    if !value.is_finite() || !(0.0..=1.0).contains(&value) {
        return Err(HostLinkError::Validation(format!(
            "{field} must be between 0.0 and 1.0 inclusive"
        )));
    }
    Ok(())
}

/// Deserializes a JSON-Schema-required nullable field (`"type": [T, "null"]` in `required`).
/// Because `#[serde(default)]` is omitted, missing keys fail with `missing field`.
fn deserialize_required_nullable<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}

/// Deserializes an optional nullable field (`Option<Option<T>>`), distinguishing:
/// - omitted key -> `None`
/// - explicit `null` -> `Some(None)`
/// - explicit value -> `Some(Some(val))`
fn deserialize_present_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Deserializes a JSON-Schema `"type": "number", "minimum": 0` millisecond timestamp/duration
/// into `u64`, accepting both JSON integers (`18250`) and finite non-negative floats (`18250.5`),
/// while rejecting negative numbers, NaN/Inf, and non-numeric types.
fn deserialize_non_negative_ms<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::Number(num) => {
            if let Some(u) = num.as_u64() {
                return Ok(u);
            }
            if let Some(i) = num.as_i64() {
                if i < 0 {
                    return Err(serde::de::Error::custom(
                        "expected non-negative number (>= 0)",
                    ));
                }
                return Ok(i as u64);
            }
            if let Some(f) = num.as_f64() {
                if !f.is_finite() || f < 0.0 || f > (u64::MAX as f64) {
                    return Err(serde::de::Error::custom(
                        "expected finite non-negative number (>= 0)",
                    ));
                }
                return Ok(f.trunc() as u64);
            }
            Err(serde::de::Error::custom("invalid numeric value"))
        }
        _ => Err(serde::de::Error::custom(
            "expected non-negative JSON number",
        )),
    }
}

/// Deserializes an optional nullable `"type": ["number", "null"], "minimum": 0` field.
fn deserialize_present_nullable_non_negative_ms<'de, D>(
    deserializer: D,
) -> Result<Option<Option<u64>>, D::Error>
where
    D: Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::Null => Ok(Some(None)),
        other => deserialize_non_negative_ms(other)
            .map(|ms| Some(Some(ms)))
            .map_err(serde::de::Error::custom),
    }
}

/// Deserializes an optional `"type": "number", "minimum": 0` field.
fn deserialize_optional_non_negative_ms<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: Deserializer<'de>,
{
    deserialize_non_negative_ms(deserializer).map(Some)
}

/// Deserializes an optional non-nullable JSON field (`Option<T>`), accepting an omitted key
/// (via `#[serde(default)]`) or a valid non-null `T`, while strictly rejecting explicit `null`.
fn deserialize_optional_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// Deserializes an optional arbitrary JSON field (`data` on `IntentReply`), distinguishing:
/// - omitted key -> `None`
/// - explicit `null` -> `Some(Value::Null)`
/// - explicit value -> `Some(val)`
fn deserialize_optional_any<'de, D>(deserializer: D) -> Result<Option<Value>, D::Error>
where
    D: Deserializer<'de>,
{
    Value::deserialize(deserializer).map(Some)
}

// ============================================================================
// Core Enums
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostDomain {
    Notebook,
    Capture,
    Playback,
    Vault,
}

impl HostDomain {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Notebook => "notebook",
            Self::Capture => "capture",
            Self::Playback => "playback",
            Self::Vault => "vault",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum HostErrorCode {
    UnsupportedCapability,
    ValidationError,
    Conflict,
    VaultCorrupted,
    PermissionDenied,
    NotFound,
    NetworkError,
    InternalError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostError {
    pub code: HostErrorCode,
    pub user_message: String,
}

impl HostError {
    pub fn new(code: HostErrorCode, user_message: impl Into<String>) -> Self {
        Self {
            code,
            user_message: user_message.into(),
        }
    }

    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("error.userMessage", &self.user_message)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StatePatchKind {
    Reset,
    Delta,
}

// ============================================================================
// Notebook Domain Types
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LectureStatus {
    Recording,
    Paused,
    Completed,
}

impl LectureStatus {
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::Recording => "RECORDING",
            Self::Paused => "PAUSED",
            Self::Completed => "COMPLETED",
        }
    }

    pub fn from_db_str(s: &str) -> Result<Self, HostLinkError> {
        match s {
            "RECORDING" => Ok(Self::Recording),
            "PAUSED" => Ok(Self::Paused),
            "COMPLETED" => Ok(Self::Completed),
            other => Err(HostLinkError::Validation(format!(
                "invalid LectureStatus '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockType {
    H1,
    H2,
    H3,
    Paragraph,
    Bullet,
    Numbered,
    Callout,
    Code,
    Math,
    Divider,
    AudioBookmark,
}

impl BlockType {
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::H1 => "h1",
            Self::H2 => "h2",
            Self::H3 => "h3",
            Self::Paragraph => "paragraph",
            Self::Bullet => "bullet",
            Self::Numbered => "numbered",
            Self::Callout => "callout",
            Self::Code => "code",
            Self::Math => "math",
            Self::Divider => "divider",
            Self::AudioBookmark => "audio_bookmark",
        }
    }

    pub fn from_db_str(s: &str) -> Result<Self, HostLinkError> {
        match s {
            "h1" => Ok(Self::H1),
            "h2" => Ok(Self::H2),
            "h3" => Ok(Self::H3),
            "paragraph" => Ok(Self::Paragraph),
            "bullet" => Ok(Self::Bullet),
            "numbered" => Ok(Self::Numbered),
            "callout" => Ok(Self::Callout),
            "code" => Ok(Self::Code),
            "math" => Ok(Self::Math),
            "divider" => Ok(Self::Divider),
            "audio_bookmark" => Ok(Self::AudioBookmark),
            other => Err(HostLinkError::Validation(format!(
                "invalid BlockType '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockStatus {
    Draft,
    Stable,
    Retracted,
    UserLocked,
}

impl BlockStatus {
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Stable => "stable",
            Self::Retracted => "retracted",
            Self::UserLocked => "user_locked",
        }
    }

    pub fn from_db_str(s: &str) -> Result<Self, HostLinkError> {
        match s {
            "draft" => Ok(Self::Draft),
            "stable" => Ok(Self::Stable),
            "retracted" => Ok(Self::Retracted),
            "user_locked" => Ok(Self::UserLocked),
            other => Err(HostLinkError::Validation(format!(
                "invalid BlockStatus '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CalloutKind {
    Definition,
    Warning,
    ExamTip,
    Note,
}

impl CalloutKind {
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::Definition => "definition",
            Self::Warning => "warning",
            Self::ExamTip => "exam_tip",
            Self::Note => "note",
        }
    }

    pub fn from_db_str(s: &str) -> Result<Self, HostLinkError> {
        match s {
            "definition" => Ok(Self::Definition),
            "warning" => Ok(Self::Warning),
            "exam_tip" => Ok(Self::ExamTip),
            "note" => Ok(Self::Note),
            other => Err(HostLinkError::Validation(format!(
                "invalid CalloutKind '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportMode {
    Clipboard,
    File,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefinementPhase {
    Idle,
    RefiningWindow,
    FinishingAudio,
    DeepReview,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QaRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Course {
    pub id: String,
    pub title: String,
    pub color_hex: String,
    pub glossary_hint: String,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Course {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("course.id", &self.id)?;
        ensure_non_blank("course.title", &self.title)?;
        ensure_non_blank("course.colorHex", &self.color_hex)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lecture {
    pub id: String,
    pub course_id: String,
    pub title: String,
    pub started_at: i64,
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub ended_at: Option<i64>,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub duration_ms: u64,
    pub audio_path: String,
    pub status: LectureStatus,
}

impl Lecture {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("lecture.id", &self.id)?;
        ensure_non_blank("lecture.courseId", &self.course_id)?;
        ensure_non_blank("lecture.title", &self.title)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NoteBlock {
    pub id: String,
    pub lecture_id: String,
    pub sort_key: String,
    #[serde(rename = "type")]
    pub block_type: BlockType,
    pub content_md: String,
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub code_lang: Option<String>,
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub callout_kind: Option<CalloutKind>,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub audio_start_ms: u64,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub audio_end_ms: u64,
    pub status: BlockStatus,
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub superseded_by: Option<String>,
    pub revision: u64,
    pub updated_at: i64,
}

impl NoteBlock {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("noteBlock.id", &self.id)?;
        ensure_non_blank("noteBlock.lectureId", &self.lecture_id)?;
        ensure_non_blank("noteBlock.sortKey", &self.sort_key)?;
        if self.revision < 1 {
            return Err(HostLinkError::Validation(
                "noteBlock.revision must be >= 1".to_string(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchHit {
    pub block_id: String,
    pub lecture_id: String,
    pub course_id: String,
    pub lecture_title: String,
    pub course_title: String,
    pub block_type: BlockType,
    pub snippet: String,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub audio_start_ms: u64,
    pub rank: f64,
}

impl SearchHit {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("searchHit.blockId", &self.block_id)?;
        ensure_non_blank("searchHit.lectureId", &self.lecture_id)?;
        ensure_non_blank("searchHit.courseId", &self.course_id)?;
        ensure_finite("searchHit.rank", self.rank)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum BlockDelta {
    #[serde(rename_all = "camelCase")]
    Insert {
        block: NoteBlock,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_nullable"
        )]
        after_block_id: Option<Option<String>>,
    },
    #[serde(rename_all = "camelCase")]
    Update { block: NoteBlock },
    #[serde(rename_all = "camelCase")]
    Retract {
        block_id: String,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_nullable"
        )]
        reason: Option<Option<String>>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_nullable"
        )]
        superseded_by: Option<Option<String>>,
    },
    #[serde(rename_all = "camelCase")]
    Replace {
        retracted_block_id: String,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_nullable"
        )]
        reason: Option<Option<String>>,
        replacement: NoteBlock,
    },
}

impl BlockDelta {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        match self {
            Self::Insert { block, .. } | Self::Update { block } => block.validate(),
            Self::Retract { block_id, .. } => ensure_non_blank("blockDelta.blockId", block_id),
            Self::Replace {
                retracted_block_id,
                replacement,
                ..
            } => {
                ensure_non_blank("blockDelta.retractedBlockId", retracted_block_id)?;
                replacement.validate()
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QaCitation {
    pub label: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub block_id: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable_non_negative_ms"
    )]
    pub audio_start_ms: Option<Option<u64>>,
}

impl QaCitation {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("qaCitation.label", &self.label)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QaAppliedEditSummary {
    pub action_id: String,
    pub summary: String,
    pub changed_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undone: Option<bool>,
}

impl QaAppliedEditSummary {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("qaAppliedEdit.actionId", &self.action_id)?;
        ensure_non_blank("qaAppliedEdit.summary", &self.summary)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QaTurn {
    pub id: String,
    pub lecture_id: String,
    pub role: QaRole,
    pub content_md: String,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub citations: Option<Vec<QaCitation>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub applied_edit: Option<Option<QaAppliedEditSummary>>,
}

impl QaTurn {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("qaTurn.id", &self.id)?;
        ensure_non_blank("qaTurn.lectureId", &self.lecture_id)?;
        if let Some(citations) = &self.citations {
            for citation in citations {
                citation.validate()?;
            }
        }
        if let Some(Some(edit)) = &self.applied_edit {
            edit.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RefinementStatus {
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub lecture_id: Option<String>,
    pub phase: RefinementPhase,
    pub label: String,
    pub progress: f64,
}

impl RefinementStatus {
    pub fn idle(lecture_id: Option<String>) -> Self {
        Self {
            lecture_id,
            phase: RefinementPhase::Idle,
            label: String::new(),
            progress: 0.0,
        }
    }

    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_unit_interval("refinement.progress", self.progress)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", deny_unknown_fields)]
pub enum RunAssistantPayload {
    #[serde(rename = "ask", rename_all = "camelCase")]
    Ask {
        lecture_id: String,
        question: String,
    },
    #[serde(rename = "undoQa", rename_all = "camelCase")]
    UndoQa {
        lecture_id: String,
        action_id: String,
    },
    #[serde(rename = "clearQa", rename_all = "camelCase")]
    ClearQa { lecture_id: String },
    #[serde(rename = "polish", rename_all = "camelCase")]
    Polish { lecture_id: String },
    #[serde(rename = "rebuild", rename_all = "camelCase")]
    Rebuild { lecture_id: String },
}

impl RunAssistantPayload {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        match self {
            Self::Ask {
                lecture_id,
                question,
            } => {
                ensure_non_blank("runAssistant.lectureId", lecture_id)?;
                ensure_non_blank("runAssistant.question", question)
            }
            Self::UndoQa {
                lecture_id,
                action_id,
            } => {
                ensure_non_blank("runAssistant.lectureId", lecture_id)?;
                ensure_non_blank("runAssistant.actionId", action_id)
            }
            Self::ClearQa { lecture_id }
            | Self::Polish { lecture_id }
            | Self::Rebuild { lecture_id } => {
                ensure_non_blank("runAssistant.lectureId", lecture_id)
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentProjection {
    pub courses: Vec<Course>,
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub active_course_id: Option<String>,
    pub lectures: Vec<Lecture>,
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub active_lecture_id: Option<String>,
    pub blocks: Vec<NoteBlock>,
    pub revision: u64,
    pub qa_turns: Vec<QaTurn>,
    pub refinement: RefinementStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_hits: Option<Vec<SearchHit>>,
}

impl DocumentProjection {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        for course in &self.courses {
            course.validate()?;
        }
        for lecture in &self.lectures {
            lecture.validate()?;
        }
        for block in &self.blocks {
            block.validate()?;
        }
        for turn in &self.qa_turns {
            turn.validate()?;
        }
        self.refinement.validate()?;
        if let Some(hits) = &self.search_hits {
            for hit in hits {
                hit.validate()?;
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotebookDeltaPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lecture_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mutations: Option<Vec<BlockDelta>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub courses: Option<Vec<Course>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub active_course_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lectures: Option<Vec<Lecture>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub active_lecture_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qa_turns: Option<Vec<QaTurn>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refinement: Option<RefinementStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_hits: Option<Vec<SearchHit>>,
}

impl NotebookDeltaPatch {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        if let Some(lecture_id) = &self.lecture_id {
            ensure_non_blank("notebookDelta.lectureId", lecture_id)?;
        }
        if let Some(mutations) = &self.mutations {
            for delta in mutations {
                delta.validate()?;
            }
        }
        if let Some(courses) = &self.courses {
            for course in courses {
                course.validate()?;
            }
        }
        if let Some(lectures) = &self.lectures {
            for lecture in lectures {
                lecture.validate()?;
            }
        }
        if let Some(turns) = &self.qa_turns {
            for turn in turns {
                turn.validate()?;
            }
        }
        if let Some(refinement) = &self.refinement {
            refinement.validate()?;
        }
        if let Some(hits) = &self.search_hits {
            for hit in hits {
                hit.validate()?;
            }
        }
        Ok(())
    }
}

// ============================================================================
// Capture Domain Types
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CaptureState {
    Idle,
    Recording,
    Paused,
    Finalizing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionKind {
    Microphone,
    Notifications,
    Battery,
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionStatus {
    pub microphone_granted: bool,
    pub notifications_granted: bool,
    pub battery_unrestricted: bool,
}

impl Default for PermissionStatus {
    fn default() -> Self {
        Self {
            microphone_granted: true,
            notifications_granted: true,
            battery_unrestricted: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CaptureSourceKind {
    Mic,
    Meeting,
    System,
    App,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureSourceOption {
    pub id: String,
    pub label: String,
    pub kind: CaptureSourceKind,
}

impl CaptureSourceOption {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("captureSource.id", &self.id)?;
        ensure_non_blank("captureSource.label", &self.label)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AbnormalTerminationInfo {
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub occurred_at_ms: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub lecture_id: Option<Option<String>>,
    pub reason: String,
    pub oem_guidance_available: bool,
}

impl AbnormalTerminationInfo {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("abnormalTermination.reason", &self.reason)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureProjection {
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub lecture_id: Option<String>,
    pub capture_state: CaptureState,
    pub active_source_id: String,
    pub capture_sources: Vec<CaptureSourceOption>,
    pub pending_chunks: u32,
    pub is_silenced: bool,
    pub permissions: PermissionStatus,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub last_abnormal_termination: Option<Option<AbnormalTerminationInfo>>,
}

impl CaptureProjection {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("captureProjection.activeSourceId", &self.active_source_id)?;
        for src in &self.capture_sources {
            src.validate()?;
        }
        if let Some(Some(info)) = &self.last_abnormal_termination {
            info.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureDeltaPatch {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub lecture_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_state: Option<CaptureState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_sources: Option<Vec<CaptureSourceOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_chunks: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_silenced: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<PermissionStatus>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub last_abnormal_termination: Option<Option<AbnormalTerminationInfo>>,
}

impl CaptureDeltaPatch {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        if let Some(active_source_id) = &self.active_source_id {
            ensure_non_blank("captureDelta.activeSourceId", active_source_id)?;
        }
        if let Some(sources) = &self.capture_sources {
            for src in sources {
                src.validate()?;
            }
        }
        if let Some(Some(info)) = &self.last_abnormal_termination {
            info.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureTelemetryPayload {
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub lecture_id: Option<String>,
    pub capture_state: CaptureState,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub elapsed_ms: u64,
    pub rms_db: f64,
    pub pending_chunks: u32,
    pub is_silenced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_speech_active: Option<bool>,
}

impl CaptureTelemetryPayload {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_finite("captureTelemetry.rmsDb", self.rms_db)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptionSource {
    LiveAudio,
    MeetCaption,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptionTelemetryPayload {
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub lecture_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub line_id: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub speaker: Option<Option<String>>,
    pub text: String,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub timestamp_ms: u64,
    pub source: CaptionSource,
}

impl CaptionTelemetryPayload {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        Ok(())
    }
}

// ============================================================================
// Playback Domain Types
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlaybackProjection {
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub lecture_id: Option<String>,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub duration_ms: u64,
    pub is_playing: bool,
    pub speed: f64,
    pub available: bool,
}

impl PlaybackProjection {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_positive_finite("playbackProjection.speed", self.speed)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlaybackDeltaPatch {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub lecture_id: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_negative_ms"
    )]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_playing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available: Option<bool>,
}

impl PlaybackDeltaPatch {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        if let Some(speed) = self.speed {
            ensure_positive_finite("playbackDelta.speed", speed)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlaybackTelemetryPayload {
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub lecture_id: Option<String>,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub position_ms: u64,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub duration_ms: u64,
    pub is_playing: bool,
    pub speed: f64,
}

impl PlaybackTelemetryPayload {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_positive_finite("playbackTelemetry.speed", self.speed)
    }
}

// ============================================================================
// Vault & Preferences Domain Types
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppTheme {
    #[default]
    Light,
    Dark,
}

impl AppTheme {
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }

    pub fn from_db_str(s: &str) -> Result<Self, HostLinkError> {
        match s {
            "light" => Ok(Self::Light),
            "dark" => Ok(Self::Dark),
            other => Err(HostLinkError::Validation(format!(
                "invalid AppTheme '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VaultStatus {
    Ok,
    Corrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoteSummaryStyle {
    #[default]
    Auto,
    Study,
    Meeting,
    Concise,
    Custom,
}

impl NoteSummaryStyle {
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Study => "study",
            Self::Meeting => "meeting",
            Self::Concise => "concise",
            Self::Custom => "custom",
        }
    }

    pub fn from_db_str(s: &str) -> Result<Self, HostLinkError> {
        match s {
            "auto" => Ok(Self::Auto),
            "study" => Ok(Self::Study),
            "meeting" => Ok(Self::Meeting),
            "concise" => Ok(Self::Concise),
            "custom" => Ok(Self::Custom),
            other => Err(HostLinkError::Validation(format!(
                "invalid NoteSummaryStyle '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FinalReviewDepth {
    #[default]
    Thorough,
    Standard,
    Off,
}

impl FinalReviewDepth {
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::Thorough => "thorough",
            Self::Standard => "standard",
            Self::Off => "off",
        }
    }

    pub fn from_db_str(s: &str) -> Result<Self, HostLinkError> {
        match s {
            "thorough" => Ok(Self::Thorough),
            "standard" => Ok(Self::Standard),
            "off" => Ok(Self::Off),
            other => Err(HostLinkError::Validation(format!(
                "invalid FinalReviewDepth '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CapturePace {
    #[default]
    Balanced,
    Fast,
}

impl CapturePace {
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::Balanced => "balanced",
            Self::Fast => "fast",
        }
    }

    pub fn from_db_str(s: &str) -> Result<Self, HostLinkError> {
        match s {
            "balanced" => Ok(Self::Balanced),
            "fast" => Ok(Self::Fast),
            other => Err(HostLinkError::Validation(format!(
                "invalid CapturePace '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StudioPreferences {
    pub summary_style: NoteSummaryStyle,
    pub custom_summary_prompt: String,
    pub final_review_depth: FinalReviewDepth,
    pub capture_pace: CapturePace,
    pub mic_sensitivity: i32,
    pub noise_suppression: bool,
    pub auto_record_meetings: bool,
    pub save_local_audio_backup: bool,
}

impl Default for StudioPreferences {
    fn default() -> Self {
        Self {
            summary_style: NoteSummaryStyle::Auto,
            custom_summary_prompt: String::new(),
            final_review_depth: FinalReviewDepth::Thorough,
            capture_pace: CapturePace::Balanced,
            mic_sensitivity: 75,
            noise_suppression: true,
            auto_record_meetings: true,
            save_local_audio_backup: false,
        }
    }
}

impl StudioPreferences {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        if !(MIN_MIC_SENSITIVITY..=MAX_MIC_SENSITIVITY).contains(&self.mic_sensitivity) {
            return Err(HostLinkError::Validation(format!(
                "studioPreferences.micSensitivity must be within {MIN_MIC_SENSITIVITY}..={MAX_MIC_SENSITIVITY}, got {}",
                self.mic_sensitivity
            )));
        }
        if self.custom_summary_prompt.chars().count() > MAX_CUSTOM_SUMMARY_PROMPT_CHARS {
            return Err(HostLinkError::Validation(format!(
                "studioPreferences.customSummaryPrompt must be <= {MAX_CUSTOM_SUMMARY_PROMPT_CHARS} chars"
            )));
        }
        Ok(())
    }

    pub fn apply_patch(&self, patch: &StudioPreferencesPatch) -> Result<Self, HostLinkError> {
        patch.validate()?;
        let next = Self {
            summary_style: patch.summary_style.unwrap_or(self.summary_style),
            custom_summary_prompt: patch
                .custom_summary_prompt
                .clone()
                .unwrap_or_else(|| self.custom_summary_prompt.clone()),
            final_review_depth: patch.final_review_depth.unwrap_or(self.final_review_depth),
            capture_pace: patch.capture_pace.unwrap_or(self.capture_pace),
            mic_sensitivity: patch.mic_sensitivity.unwrap_or(self.mic_sensitivity),
            noise_suppression: patch.noise_suppression.unwrap_or(self.noise_suppression),
            auto_record_meetings: patch
                .auto_record_meetings
                .unwrap_or(self.auto_record_meetings),
            save_local_audio_backup: patch
                .save_local_audio_backup
                .unwrap_or(self.save_local_audio_backup),
        };
        next.validate()?;
        Ok(next)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StudioPreferencesPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_style: Option<NoteSummaryStyle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_summary_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_review_depth: Option<FinalReviewDepth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_pace: Option<CapturePace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mic_sensitivity: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noise_suppression: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_record_meetings: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_local_audio_backup: Option<bool>,
}

impl StudioPreferencesPatch {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        if let Some(mic) = self.mic_sensitivity
            && !(MIN_MIC_SENSITIVITY..=MAX_MIC_SENSITIVITY).contains(&mic)
        {
            return Err(HostLinkError::Validation(format!(
                "studioPreferencesPatch.micSensitivity must be within {MIN_MIC_SENSITIVITY}..={MAX_MIC_SENSITIVITY}, got {mic}"
            )));
        }
        if let Some(prompt) = &self.custom_summary_prompt
            && prompt.chars().count() > MAX_CUSTOM_SUMMARY_PROMPT_CHARS
        {
            return Err(HostLinkError::Validation(format!(
                "studioPreferencesPatch.customSummaryPrompt must be <= {MAX_CUSTOM_SUMMARY_PROMPT_CHARS} chars"
            )));
        }
        Ok(())
    }
}

pub const DEFAULT_AI_MODEL: &str = "gemini-flash-lite-latest";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EndpointConfig {
    pub base_url: String,
    pub live_model: String,
    pub consolidator_model: String,
    pub cf_access_client_id: String,
    #[serde(default = "default_thinking_effort_mode")]
    pub thinking_effort_mode: String,
    #[serde(default)]
    pub custom_thinking_effort: String,
}

fn default_thinking_effort_mode() -> String {
    "model-default".to_string()
}

fn validate_thinking_fields(mode: &str, custom: &str) -> Result<(), HostLinkError> {
    if !matches!(mode, "model-default" | "low" | "medium" | "high" | "custom")
        || custom.chars().count() > 48
    {
        return Err(HostLinkError::Validation(
            "invalid endpoint thinking effort".to_string(),
        ));
    }
    Ok(())
}

impl Default for EndpointConfig {
    fn default() -> Self {
        Self {
            base_url: String::new(),
            live_model: DEFAULT_AI_MODEL.to_string(),
            consolidator_model: DEFAULT_AI_MODEL.to_string(),
            cf_access_client_id: String::new(),
            thinking_effort_mode: default_thinking_effort_mode(),
            custom_thinking_effort: String::new(),
        }
    }
}

impl EndpointConfig {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        validate_thinking_fields(&self.thinking_effort_mode, &self.custom_thinking_effort)
    }

    pub fn apply_patch(&self, patch: &EndpointConfigPatch) -> Self {
        Self {
            base_url: patch
                .base_url
                .clone()
                .unwrap_or_else(|| self.base_url.clone()),
            live_model: patch
                .live_model
                .clone()
                .unwrap_or_else(|| self.live_model.clone()),
            consolidator_model: patch
                .consolidator_model
                .clone()
                .unwrap_or_else(|| self.consolidator_model.clone()),
            cf_access_client_id: patch
                .cf_access_client_id
                .clone()
                .unwrap_or_else(|| self.cf_access_client_id.clone()),
            thinking_effort_mode: patch
                .thinking_effort_mode
                .clone()
                .unwrap_or_else(|| self.thinking_effort_mode.clone()),
            custom_thinking_effort: patch
                .custom_thinking_effort
                .clone()
                .unwrap_or_else(|| self.custom_thinking_effort.clone()),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EndpointConfigPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consolidator_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cf_access_client_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_null"
    )]
    pub thinking_effort_mode: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_null"
    )]
    pub custom_thinking_effort: Option<String>,
}

impl EndpointConfigPatch {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        if let Some(mode) = &self.thinking_effort_mode {
            validate_thinking_fields(mode, self.custom_thinking_effort.as_deref().unwrap_or(""))?;
        } else if self
            .custom_thinking_effort
            .as_deref()
            .unwrap_or("")
            .chars()
            .count()
            > 48
        {
            return Err(HostLinkError::Validation(
                "invalid endpoint thinking effort".to_string(),
            ));
        }
        Ok(())
    }
}

/// Tri-state patch for write-only secrets:
/// - `Preserve` (omitted in JSON): keep vaulted value untouched
/// - `Clear` (`null` in JSON): delete only this secret key
/// - `Overwrite(String)` (non-empty string in JSON): replace stored secret
///
/// Implements a redacted `Debug` so raw secrets are never printed.
#[derive(Clone, PartialEq, Eq, Default)]
pub enum SecretPatch {
    #[default]
    Preserve,
    Clear,
    Overwrite(String),
}

impl SecretPatch {
    pub const fn is_preserve(&self) -> bool {
        matches!(self, Self::Preserve)
    }

    pub fn validate(&self, field: &str) -> Result<(), HostLinkError> {
        if let Self::Overwrite(secret) = self {
            ensure_non_blank(field, secret)?;
        }
        Ok(())
    }
}

impl fmt::Debug for SecretPatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Preserve => f.write_str("SecretPatch::Preserve"),
            Self::Clear => f.write_str("SecretPatch::Clear"),
            Self::Overwrite(_) => f.write_str("SecretPatch::Overwrite([REDACTED])"),
        }
    }
}

impl Serialize for SecretPatch {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::Preserve | Self::Clear => serializer.serialize_none(),
            Self::Overwrite(value) => serializer.serialize_str(value),
        }
    }
}

impl<'de> Deserialize<'de> for SecretPatch {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        match Option::<String>::deserialize(deserializer)? {
            None => Ok(Self::Clear),
            Some(value) if value.trim().is_empty() => Err(serde::de::Error::custom(
                "write-only secret must be null or a non-empty string",
            )),
            Some(value) => Ok(Self::Overwrite(value)),
        }
    }
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteOnlySecrets {
    #[serde(default, skip_serializing_if = "SecretPatch::is_preserve")]
    pub api_key: SecretPatch,
    #[serde(default, skip_serializing_if = "SecretPatch::is_preserve")]
    pub cf_access_client_secret: SecretPatch,
}

impl WriteOnlySecrets {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        self.api_key.validate("writeOnlySecrets.apiKey")?;
        self.cf_access_client_secret
            .validate("writeOnlySecrets.cfAccessClientSecret")?;
        Ok(())
    }

    pub fn has_any_edit(&self) -> bool {
        !self.api_key.is_preserve() || !self.cf_access_client_secret.is_preserve()
    }
}

impl fmt::Debug for WriteOnlySecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WriteOnlySecrets")
            .field("api_key", &self.api_key)
            .field("cf_access_client_secret", &self.cf_access_client_secret)
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostCapabilities {
    pub cloud_sync: bool,
    pub byok_mode: bool,
    pub assistant_available: bool,
}

impl Default for HostCapabilities {
    fn default() -> Self {
        Self {
            cloud_sync: false,
            byok_mode: true,
            assistant_available: false,
        }
    }
}

/// Redacted vault projection emitted to WebView: boolean presence flags only, zero raw secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultProjection {
    pub theme: AppTheme,
    pub endpoint: EndpointConfig,
    pub has_api_key: bool,
    pub has_cf_access: bool,
    pub vault_status: VaultStatus,
    pub preferences: StudioPreferences,
    pub capabilities: HostCapabilities,
}

impl VaultProjection {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        self.preferences.validate()?;
        self.endpoint.validate()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultDeltaPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme: Option<AppTheme>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<EndpointConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_api_key: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_cf_access: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_status: Option<VaultStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferences: Option<StudioPreferences>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<HostCapabilities>,
}

impl VaultDeltaPatch {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        if let Some(endpoint) = &self.endpoint {
            endpoint.validate()?;
        }
        if let Some(preferences) = &self.preferences {
            preferences.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EndpointHealthResult {
    pub ok: bool,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub latency_ms: u64,
    pub model: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub error: Option<Option<String>>,
}

// ============================================================================
// Intent Request Payloads
// ============================================================================

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotebookReadyPayload {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub anchor_block_id: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CourseIdPayload {
    pub course_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveCoursePayload {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub id: Option<Option<String>>,
    pub title: String,
    pub color_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glossary_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LectureIdPayload {
    pub lecture_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenameLecturePayload {
    pub lecture_id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditBlockPayload {
    pub lecture_id: String,
    pub block_id: String,
    #[serde(
        default,
        rename = "type",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub block_type: Option<Option<BlockType>>,
    pub content_md: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub code_lang: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateBlockPayload {
    pub lecture_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub after_block_id: Option<Option<String>>,
    #[serde(rename = "type")]
    pub block_type: BlockType,
    pub content_md: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub code_lang: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub callout_kind: Option<Option<CalloutKind>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteBlockPayload {
    pub lecture_id: String,
    pub block_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchPayload {
    pub query: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchTasksPayload {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportMarkdownPayload {
    pub lecture_id: String,
    pub mode: ExportMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveAnchorPayload {
    pub lecture_id: String,
    #[serde(deserialize_with = "deserialize_required_nullable")]
    pub block_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureStartPayload {
    pub course_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub title: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub source_id: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureSelectSourcePayload {
    pub source_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureRequestPermissionsPayload {
    pub kind: PermissionKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlaybackSeekPayload {
    pub lecture_id: String,
    #[serde(deserialize_with = "deserialize_non_negative_ms")]
    pub position_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlaybackTogglePlayPausePayload {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub lecture_id: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlaybackSetSpeedPayload {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_nullable"
    )]
    pub lecture_id: Option<Option<String>>,
    pub speed: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultSetThemePayload {
    pub theme: AppTheme,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultUpdateEndpointPayload {
    pub config: EndpointConfigPatch,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_only_secrets: Option<WriteOnlySecrets>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultTestEndpointPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<EndpointConfigPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_only_secrets: Option<WriteOnlySecrets>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultResetPayload {}

#[derive(Debug, Clone, PartialEq)]
pub enum IntentOp {
    NotebookReady(NotebookReadyPayload),
    NotebookSelectCourse(CourseIdPayload),
    NotebookSaveCourse(SaveCoursePayload),
    NotebookDeleteCourse(CourseIdPayload),
    NotebookSelectLecture(LectureIdPayload),
    NotebookDeleteLecture(LectureIdPayload),
    NotebookRenameLecture(RenameLecturePayload),
    NotebookEditBlock(EditBlockPayload),
    NotebookCreateBlock(CreateBlockPayload),
    NotebookDeleteBlock(DeleteBlockPayload),
    NotebookSearch(SearchPayload),
    NotebookSearchTasks(SearchTasksPayload),
    NotebookExportMarkdown(ExportMarkdownPayload),
    NotebookSaveAnchor(SaveAnchorPayload),
    NotebookRunAssistant(RunAssistantPayload),

    CaptureStart(CaptureStartPayload),
    CapturePause(LectureIdPayload),
    CaptureResume(LectureIdPayload),
    CaptureStop(LectureIdPayload),
    CaptureSelectSource(CaptureSelectSourcePayload),
    CaptureRequestPermissions(CaptureRequestPermissionsPayload),

    PlaybackSeek(PlaybackSeekPayload),
    PlaybackTogglePlayPause(PlaybackTogglePlayPausePayload),
    PlaybackSetSpeed(PlaybackSetSpeedPayload),

    VaultSetTheme(VaultSetThemePayload),
    VaultUpdatePreferences(StudioPreferencesPatch),
    VaultUpdateEndpoint(VaultUpdateEndpointPayload),
    VaultTestEndpoint(VaultTestEndpointPayload),
    VaultReset(VaultResetPayload),
}

impl IntentOp {
    pub const fn domain(&self) -> HostDomain {
        match self {
            Self::NotebookReady(_)
            | Self::NotebookSelectCourse(_)
            | Self::NotebookSaveCourse(_)
            | Self::NotebookDeleteCourse(_)
            | Self::NotebookSelectLecture(_)
            | Self::NotebookDeleteLecture(_)
            | Self::NotebookRenameLecture(_)
            | Self::NotebookEditBlock(_)
            | Self::NotebookCreateBlock(_)
            | Self::NotebookDeleteBlock(_)
            | Self::NotebookSearch(_)
            | Self::NotebookSearchTasks(_)
            | Self::NotebookExportMarkdown(_)
            | Self::NotebookSaveAnchor(_)
            | Self::NotebookRunAssistant(_) => HostDomain::Notebook,
            Self::CaptureStart(_)
            | Self::CapturePause(_)
            | Self::CaptureResume(_)
            | Self::CaptureStop(_)
            | Self::CaptureSelectSource(_)
            | Self::CaptureRequestPermissions(_) => HostDomain::Capture,
            Self::PlaybackSeek(_)
            | Self::PlaybackTogglePlayPause(_)
            | Self::PlaybackSetSpeed(_) => HostDomain::Playback,
            Self::VaultSetTheme(_)
            | Self::VaultUpdatePreferences(_)
            | Self::VaultUpdateEndpoint(_)
            | Self::VaultTestEndpoint(_)
            | Self::VaultReset(_) => HostDomain::Vault,
        }
    }

    pub const fn op_name(&self) -> &'static str {
        match self {
            Self::NotebookReady(_) => "notebook.ready",
            Self::NotebookSelectCourse(_) => "notebook.selectCourse",
            Self::NotebookSaveCourse(_) => "notebook.saveCourse",
            Self::NotebookDeleteCourse(_) => "notebook.deleteCourse",
            Self::NotebookSelectLecture(_) => "notebook.selectLecture",
            Self::NotebookDeleteLecture(_) => "notebook.deleteLecture",
            Self::NotebookRenameLecture(_) => "notebook.renameLecture",
            Self::NotebookEditBlock(_) => "notebook.editBlock",
            Self::NotebookCreateBlock(_) => "notebook.createBlock",
            Self::NotebookDeleteBlock(_) => "notebook.deleteBlock",
            Self::NotebookSearch(_) => "notebook.search",
            Self::NotebookSearchTasks(_) => "notebook.searchTasks",
            Self::NotebookExportMarkdown(_) => "notebook.exportMarkdown",
            Self::NotebookSaveAnchor(_) => "notebook.saveAnchor",
            Self::NotebookRunAssistant(_) => "notebook.runAssistant",
            Self::CaptureStart(_) => "capture.start",
            Self::CapturePause(_) => "capture.pause",
            Self::CaptureResume(_) => "capture.resume",
            Self::CaptureStop(_) => "capture.stop",
            Self::CaptureSelectSource(_) => "capture.selectSource",
            Self::CaptureRequestPermissions(_) => "capture.requestPermissions",
            Self::PlaybackSeek(_) => "playback.seek",
            Self::PlaybackTogglePlayPause(_) => "playback.togglePlayPause",
            Self::PlaybackSetSpeed(_) => "playback.setSpeed",
            Self::VaultSetTheme(_) => "vault.setTheme",
            Self::VaultUpdatePreferences(_) => "vault.updatePreferences",
            Self::VaultUpdateEndpoint(_) => "vault.updateEndpoint",
            Self::VaultTestEndpoint(_) => "vault.testEndpoint",
            Self::VaultReset(_) => "vault.reset",
        }
    }

    pub fn validate(&self) -> Result<(), HostLinkError> {
        match self {
            Self::NotebookReady(_)
            | Self::NotebookSearch(_)
            | Self::NotebookSearchTasks(_)
            | Self::CaptureRequestPermissions(_)
            | Self::PlaybackTogglePlayPause(_)
            | Self::VaultSetTheme(_)
            | Self::VaultReset(_) => Ok(()),
            Self::NotebookSelectCourse(p) | Self::NotebookDeleteCourse(p) => {
                ensure_non_blank("payload.courseId", &p.course_id)
            }
            Self::NotebookSaveCourse(p) => {
                ensure_non_blank("payload.title", &p.title)?;
                ensure_non_blank("payload.colorHex", &p.color_hex)
            }
            Self::NotebookSelectLecture(p)
            | Self::NotebookDeleteLecture(p)
            | Self::CapturePause(p)
            | Self::CaptureResume(p)
            | Self::CaptureStop(p) => ensure_non_blank("payload.lectureId", &p.lecture_id),
            Self::NotebookRenameLecture(p) => {
                ensure_non_blank("payload.lectureId", &p.lecture_id)?;
                ensure_non_blank("payload.title", &p.title)
            }
            Self::NotebookEditBlock(p) => {
                ensure_non_blank("payload.lectureId", &p.lecture_id)?;
                ensure_non_blank("payload.blockId", &p.block_id)
            }
            Self::NotebookCreateBlock(p) => ensure_non_blank("payload.lectureId", &p.lecture_id),
            Self::NotebookDeleteBlock(p) => {
                ensure_non_blank("payload.lectureId", &p.lecture_id)?;
                ensure_non_blank("payload.blockId", &p.block_id)
            }
            Self::NotebookExportMarkdown(p) => ensure_non_blank("payload.lectureId", &p.lecture_id),
            Self::NotebookSaveAnchor(p) => ensure_non_blank("payload.lectureId", &p.lecture_id),
            Self::NotebookRunAssistant(p) => p.validate(),
            Self::CaptureStart(p) => ensure_non_blank("payload.courseId", &p.course_id),
            Self::CaptureSelectSource(p) => ensure_non_blank("payload.sourceId", &p.source_id),
            Self::PlaybackSeek(p) => ensure_non_blank("payload.lectureId", &p.lecture_id),
            Self::PlaybackSetSpeed(p) => ensure_positive_finite("payload.speed", p.speed),
            Self::VaultUpdatePreferences(p) => p.validate(),
            Self::VaultUpdateEndpoint(p) => {
                p.config.validate()?;
                if let Some(secrets) = &p.write_only_secrets {
                    secrets.validate()?;
                }
                Ok(())
            }
            Self::VaultTestEndpoint(p) => {
                if let Some(config) = &p.config {
                    config.validate()?;
                }
                if let Some(secrets) = &p.write_only_secrets {
                    secrets.validate()?;
                }
                Ok(())
            }
        }
    }

    pub fn serialize_payload_value(&self) -> Result<Value, serde_json::Error> {
        match self {
            Self::NotebookReady(p) => serde_json::to_value(p),
            Self::NotebookSelectCourse(p) | Self::NotebookDeleteCourse(p) => {
                serde_json::to_value(p)
            }
            Self::NotebookSaveCourse(p) => serde_json::to_value(p),
            Self::NotebookSelectLecture(p)
            | Self::NotebookDeleteLecture(p)
            | Self::CapturePause(p)
            | Self::CaptureResume(p)
            | Self::CaptureStop(p) => serde_json::to_value(p),
            Self::NotebookRenameLecture(p) => serde_json::to_value(p),
            Self::NotebookEditBlock(p) => serde_json::to_value(p),
            Self::NotebookCreateBlock(p) => serde_json::to_value(p),
            Self::NotebookDeleteBlock(p) => serde_json::to_value(p),
            Self::NotebookSearch(p) => serde_json::to_value(p),
            Self::NotebookSearchTasks(p) => serde_json::to_value(p),
            Self::NotebookExportMarkdown(p) => serde_json::to_value(p),
            Self::NotebookSaveAnchor(p) => serde_json::to_value(p),
            Self::NotebookRunAssistant(p) => serde_json::to_value(p),
            Self::CaptureStart(p) => serde_json::to_value(p),
            Self::CaptureSelectSource(p) => serde_json::to_value(p),
            Self::CaptureRequestPermissions(p) => serde_json::to_value(p),
            Self::PlaybackSeek(p) => serde_json::to_value(p),
            Self::PlaybackTogglePlayPause(p) => serde_json::to_value(p),
            Self::PlaybackSetSpeed(p) => serde_json::to_value(p),
            Self::VaultSetTheme(p) => serde_json::to_value(p),
            Self::VaultUpdatePreferences(p) => serde_json::to_value(p),
            Self::VaultUpdateEndpoint(p) => serde_json::to_value(p),
            Self::VaultTestEndpoint(p) => serde_json::to_value(p),
            Self::VaultReset(p) => serde_json::to_value(p),
        }
    }
}

// ============================================================================
// The 4 Canonical HostLink Wire Frames
// ============================================================================

#[derive(Debug, Clone, PartialEq)]
pub struct IntentRequest {
    pub intent_id: String,
    pub op: IntentOp,
}

impl IntentRequest {
    pub fn new(intent_id: impl Into<String>, op: IntentOp) -> Self {
        Self {
            intent_id: intent_id.into(),
            op,
        }
    }

    pub const fn domain(&self) -> HostDomain {
        self.op.domain()
    }

    pub const fn op_name(&self) -> &'static str {
        self.op.op_name()
    }

    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("intentRequest.intentId", &self.intent_id)?;
        self.op.validate()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawIntentRequest {
    frame: String,
    intent_id: String,
    domain: HostDomain,
    op: String,
    payload: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireIntentRequest<'a> {
    frame: &'static str,
    intent_id: &'a str,
    domain: HostDomain,
    op: &'static str,
    payload: Value,
}

impl Serialize for IntentRequest {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let payload = self
            .op
            .serialize_payload_value()
            .map_err(serde::ser::Error::custom)?;
        let wire = WireIntentRequest {
            frame: "intent_req",
            intent_id: &self.intent_id,
            domain: self.domain(),
            op: self.op_name(),
            payload,
        };
        wire.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for IntentRequest {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawIntentRequest::deserialize(deserializer)?;
        if raw.frame != "intent_req" {
            return Err(serde::de::Error::custom(format!(
                "expected frame 'intent_req', got '{}'",
                raw.frame
            )));
        }
        let op = match (raw.domain, raw.op.as_str()) {
            (HostDomain::Notebook, "notebook.ready") => IntentOp::NotebookReady(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.selectCourse") => IntentOp::NotebookSelectCourse(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.saveCourse") => IntentOp::NotebookSaveCourse(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.deleteCourse") => IntentOp::NotebookDeleteCourse(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.selectLecture") => IntentOp::NotebookSelectLecture(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.deleteLecture") => IntentOp::NotebookDeleteLecture(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.renameLecture") => IntentOp::NotebookRenameLecture(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.editBlock") => IntentOp::NotebookEditBlock(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.createBlock") => IntentOp::NotebookCreateBlock(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.deleteBlock") => IntentOp::NotebookDeleteBlock(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.search") => IntentOp::NotebookSearch(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.searchTasks") => IntentOp::NotebookSearchTasks(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.exportMarkdown") => IntentOp::NotebookExportMarkdown(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.saveAnchor") => IntentOp::NotebookSaveAnchor(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, "notebook.runAssistant") => IntentOp::NotebookRunAssistant(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Capture, "capture.start") => IntentOp::CaptureStart(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Capture, "capture.pause") => IntentOp::CapturePause(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Capture, "capture.resume") => IntentOp::CaptureResume(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Capture, "capture.stop") => IntentOp::CaptureStop(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Capture, "capture.selectSource") => IntentOp::CaptureSelectSource(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Capture, "capture.requestPermissions") => {
                IntentOp::CaptureRequestPermissions(
                    serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
                )
            }
            (HostDomain::Playback, "playback.seek") => IntentOp::PlaybackSeek(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Playback, "playback.togglePlayPause") => {
                IntentOp::PlaybackTogglePlayPause(
                    serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
                )
            }
            (HostDomain::Playback, "playback.setSpeed") => IntentOp::PlaybackSetSpeed(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Vault, "vault.setTheme") => IntentOp::VaultSetTheme(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Vault, "vault.updatePreferences") => IntentOp::VaultUpdatePreferences(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Vault, "vault.updateEndpoint") => IntentOp::VaultUpdateEndpoint(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Vault, "vault.testEndpoint") => IntentOp::VaultTestEndpoint(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Vault, "vault.reset") => IntentOp::VaultReset(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            (domain, other) => {
                return Err(serde::de::Error::custom(format!(
                    "unsupported or mismatched domain '{}' and op '{}'",
                    domain.as_str(),
                    other
                )));
            }
        };
        let req = Self {
            intent_id: raw.intent_id,
            op,
        };
        req.validate().map_err(serde::de::Error::custom)?;
        Ok(req)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum IntentOutcome {
    Ok { data: Option<Value> },
    Err { error: HostError },
}

#[derive(Debug, Clone, PartialEq)]
pub struct IntentReply {
    pub intent_id: String,
    pub outcome: IntentOutcome,
}

impl IntentReply {
    pub fn ok(intent_id: impl Into<String>, data: Option<Value>) -> Self {
        Self {
            intent_id: intent_id.into(),
            outcome: IntentOutcome::Ok { data },
        }
    }

    pub fn err(
        intent_id: impl Into<String>,
        code: HostErrorCode,
        user_message: impl Into<String>,
    ) -> Self {
        Self {
            intent_id: intent_id.into(),
            outcome: IntentOutcome::Err {
                error: HostError::new(code, user_message),
            },
        }
    }

    pub const fn is_ok(&self) -> bool {
        matches!(self.outcome, IntentOutcome::Ok { .. })
    }

    pub fn error(&self) -> Option<&HostError> {
        match &self.outcome {
            IntentOutcome::Err { error } => Some(error),
            IntentOutcome::Ok { .. } => None,
        }
    }

    pub fn data(&self) -> Option<&Value> {
        match &self.outcome {
            IntentOutcome::Ok { data } => data.as_ref(),
            IntentOutcome::Err { .. } => None,
        }
    }

    pub fn validate(&self) -> Result<(), HostLinkError> {
        ensure_non_blank("intentReply.intentId", &self.intent_id)?;
        if let IntentOutcome::Err { error } = &self.outcome {
            error.validate()?;
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawIntentReply {
    frame: String,
    intent_id: String,
    ok: bool,
    #[serde(default, deserialize_with = "deserialize_optional_any")]
    data: Option<Value>,
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    error: Option<HostError>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireIntentReplyOk<'a> {
    frame: &'static str,
    intent_id: &'a str,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: &'a Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireIntentReplyErr<'a> {
    frame: &'static str,
    intent_id: &'a str,
    ok: bool,
    error: &'a HostError,
}

impl Serialize for IntentReply {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match &self.outcome {
            IntentOutcome::Ok { data } => WireIntentReplyOk {
                frame: "intent_res",
                intent_id: &self.intent_id,
                ok: true,
                data,
            }
            .serialize(serializer),
            IntentOutcome::Err { error } => WireIntentReplyErr {
                frame: "intent_res",
                intent_id: &self.intent_id,
                ok: false,
                error,
            }
            .serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for IntentReply {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawIntentReply::deserialize(deserializer)?;
        if raw.frame != "intent_res" {
            return Err(serde::de::Error::custom(format!(
                "expected frame 'intent_res', got '{}'",
                raw.frame
            )));
        }
        let outcome = if raw.ok {
            if raw.error.is_some() {
                return Err(serde::de::Error::custom(
                    "intent_res with ok=true must not include error",
                ));
            }
            IntentOutcome::Ok { data: raw.data }
        } else {
            if raw.data.is_some() {
                return Err(serde::de::Error::custom(
                    "intent_res with ok=false must not include data",
                ));
            }
            let error = raw.error.ok_or_else(|| {
                serde::de::Error::custom("intent_res with ok=false must include error")
            })?;
            IntentOutcome::Err { error }
        };
        let reply = Self {
            intent_id: raw.intent_id,
            outcome,
        };
        reply.validate().map_err(serde::de::Error::custom)?;
        Ok(reply)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum StatePatchBody {
    NotebookReset(DocumentProjection),
    NotebookDelta(NotebookDeltaPatch),
    CaptureReset(CaptureProjection),
    CaptureDelta(CaptureDeltaPatch),
    PlaybackReset(PlaybackProjection),
    PlaybackDelta(PlaybackDeltaPatch),
    VaultReset(VaultProjection),
    VaultDelta(VaultDeltaPatch),
}

impl StatePatchBody {
    pub const fn domain(&self) -> HostDomain {
        match self {
            Self::NotebookReset(_) | Self::NotebookDelta(_) => HostDomain::Notebook,
            Self::CaptureReset(_) | Self::CaptureDelta(_) => HostDomain::Capture,
            Self::PlaybackReset(_) | Self::PlaybackDelta(_) => HostDomain::Playback,
            Self::VaultReset(_) | Self::VaultDelta(_) => HostDomain::Vault,
        }
    }

    pub const fn kind(&self) -> StatePatchKind {
        match self {
            Self::NotebookReset(_)
            | Self::CaptureReset(_)
            | Self::PlaybackReset(_)
            | Self::VaultReset(_) => StatePatchKind::Reset,
            Self::NotebookDelta(_)
            | Self::CaptureDelta(_)
            | Self::PlaybackDelta(_)
            | Self::VaultDelta(_) => StatePatchKind::Delta,
        }
    }

    pub fn validate(&self) -> Result<(), HostLinkError> {
        match self {
            Self::NotebookReset(p) => p.validate(),
            Self::NotebookDelta(p) => p.validate(),
            Self::CaptureReset(p) => p.validate(),
            Self::CaptureDelta(p) => p.validate(),
            Self::PlaybackReset(p) => p.validate(),
            Self::PlaybackDelta(p) => p.validate(),
            Self::VaultReset(p) => p.validate(),
            Self::VaultDelta(p) => p.validate(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct StatePatch {
    pub generation: u64,
    pub revision: Option<u64>,
    pub body: StatePatchBody,
}

impl StatePatch {
    pub fn new(generation: u64, revision: Option<u64>, body: StatePatchBody) -> Self {
        Self {
            generation,
            revision,
            body,
        }
    }

    pub const fn domain(&self) -> HostDomain {
        self.body.domain()
    }

    pub const fn kind(&self) -> StatePatchKind {
        self.body.kind()
    }

    pub fn validate(&self) -> Result<(), HostLinkError> {
        self.body.validate()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawStatePatch {
    frame: String,
    kind: StatePatchKind,
    generation: u64,
    domain: HostDomain,
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    revision: Option<u64>,
    patch: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireStatePatch {
    frame: &'static str,
    kind: StatePatchKind,
    generation: u64,
    domain: HostDomain,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<u64>,
    patch: Value,
}

impl Serialize for StatePatch {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let patch = match &self.body {
            StatePatchBody::NotebookReset(p) => serde_json::to_value(p),
            StatePatchBody::NotebookDelta(p) => serde_json::to_value(p),
            StatePatchBody::CaptureReset(p) => serde_json::to_value(p),
            StatePatchBody::CaptureDelta(p) => serde_json::to_value(p),
            StatePatchBody::PlaybackReset(p) => serde_json::to_value(p),
            StatePatchBody::PlaybackDelta(p) => serde_json::to_value(p),
            StatePatchBody::VaultReset(p) => serde_json::to_value(p),
            StatePatchBody::VaultDelta(p) => serde_json::to_value(p),
        }
        .map_err(serde::ser::Error::custom)?;

        WireStatePatch {
            frame: "state_patch",
            kind: self.kind(),
            generation: self.generation,
            domain: self.domain(),
            revision: self.revision,
            patch,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for StatePatch {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawStatePatch::deserialize(deserializer)?;
        if raw.frame != "state_patch" {
            return Err(serde::de::Error::custom(format!(
                "expected frame 'state_patch', got '{}'",
                raw.frame
            )));
        }
        let body = match (raw.domain, raw.kind) {
            (HostDomain::Notebook, StatePatchKind::Reset) => StatePatchBody::NotebookReset(
                serde_json::from_value(raw.patch).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Notebook, StatePatchKind::Delta) => StatePatchBody::NotebookDelta(
                serde_json::from_value(raw.patch).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Capture, StatePatchKind::Reset) => StatePatchBody::CaptureReset(
                serde_json::from_value(raw.patch).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Capture, StatePatchKind::Delta) => StatePatchBody::CaptureDelta(
                serde_json::from_value(raw.patch).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Playback, StatePatchKind::Reset) => StatePatchBody::PlaybackReset(
                serde_json::from_value(raw.patch).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Playback, StatePatchKind::Delta) => StatePatchBody::PlaybackDelta(
                serde_json::from_value(raw.patch).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Vault, StatePatchKind::Reset) => StatePatchBody::VaultReset(
                serde_json::from_value(raw.patch).map_err(serde::de::Error::custom)?,
            ),
            (HostDomain::Vault, StatePatchKind::Delta) => StatePatchBody::VaultDelta(
                serde_json::from_value(raw.patch).map_err(serde::de::Error::custom)?,
            ),
        };
        let frame = Self {
            generation: raw.generation,
            revision: raw.revision,
            body,
        };
        frame.validate().map_err(serde::de::Error::custom)?;
        Ok(frame)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum TelemetryFrame {
    Capture(CaptureTelemetryPayload),
    Playback(PlaybackTelemetryPayload),
    Caption(CaptionTelemetryPayload),
}

impl TelemetryFrame {
    pub const fn kind_name(&self) -> &'static str {
        match self {
            Self::Capture(_) => "capture",
            Self::Playback(_) => "playback",
            Self::Caption(_) => "caption",
        }
    }

    pub fn validate(&self) -> Result<(), HostLinkError> {
        match self {
            Self::Capture(p) => p.validate(),
            Self::Playback(p) => p.validate(),
            Self::Caption(p) => p.validate(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawTelemetryFrame {
    frame: String,
    kind: String,
    payload: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireTelemetryFrame {
    frame: &'static str,
    kind: &'static str,
    payload: Value,
}

impl Serialize for TelemetryFrame {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let payload = match self {
            Self::Capture(p) => serde_json::to_value(p),
            Self::Playback(p) => serde_json::to_value(p),
            Self::Caption(p) => serde_json::to_value(p),
        }
        .map_err(serde::ser::Error::custom)?;

        WireTelemetryFrame {
            frame: "telemetry",
            kind: self.kind_name(),
            payload,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for TelemetryFrame {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawTelemetryFrame::deserialize(deserializer)?;
        if raw.frame != "telemetry" {
            return Err(serde::de::Error::custom(format!(
                "expected frame 'telemetry', got '{}'",
                raw.frame
            )));
        }
        let frame = match raw.kind.as_str() {
            "capture" => Self::Capture(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            "playback" => Self::Playback(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            "caption" => Self::Caption(
                serde_json::from_value(raw.payload).map_err(serde::de::Error::custom)?,
            ),
            other => {
                return Err(serde::de::Error::custom(format!(
                    "unknown telemetry kind '{other}'"
                )));
            }
        };
        frame.validate().map_err(serde::de::Error::custom)?;
        Ok(frame)
    }
}

// ============================================================================
// Top-Level Frame Unions & Codec Functions
// ============================================================================

#[derive(Debug, Clone, PartialEq)]
pub enum HostToWebFrame {
    IntentRes(IntentReply),
    StatePatch(Box<StatePatch>),
    Telemetry(TelemetryFrame),
}

impl HostToWebFrame {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        match self {
            Self::IntentRes(f) => f.validate(),
            Self::StatePatch(f) => f.validate(),
            Self::Telemetry(f) => f.validate(),
        }
    }
}

impl Serialize for HostToWebFrame {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::IntentRes(f) => f.serialize(serializer),
            Self::StatePatch(f) => f.serialize(serializer),
            Self::Telemetry(f) => f.serialize(serializer),
        }
    }
}

impl From<IntentReply> for HostToWebFrame {
    fn from(value: IntentReply) -> Self {
        Self::IntentRes(value)
    }
}

impl From<StatePatch> for HostToWebFrame {
    fn from(value: StatePatch) -> Self {
        Self::StatePatch(Box::new(value))
    }
}

impl From<TelemetryFrame> for HostToWebFrame {
    fn from(value: TelemetryFrame) -> Self {
        Self::Telemetry(value)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum HostLinkFrame {
    IntentReq(IntentRequest),
    IntentRes(IntentReply),
    StatePatch(Box<StatePatch>),
    Telemetry(TelemetryFrame),
}

impl HostLinkFrame {
    pub fn validate(&self) -> Result<(), HostLinkError> {
        match self {
            Self::IntentReq(f) => f.validate(),
            Self::IntentRes(f) => f.validate(),
            Self::StatePatch(f) => f.validate(),
            Self::Telemetry(f) => f.validate(),
        }
    }
}

impl From<HostToWebFrame> for HostLinkFrame {
    fn from(value: HostToWebFrame) -> Self {
        match value {
            HostToWebFrame::IntentRes(f) => Self::IntentRes(f),
            HostToWebFrame::StatePatch(f) => Self::StatePatch(f),
            HostToWebFrame::Telemetry(f) => Self::Telemetry(f),
        }
    }
}

impl Serialize for HostLinkFrame {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::IntentReq(f) => f.serialize(serializer),
            Self::IntentRes(f) => f.serialize(serializer),
            Self::StatePatch(f) => f.serialize(serializer),
            Self::Telemetry(f) => f.serialize(serializer),
        }
    }
}

/// Parses and strictly validates any of the 4 canonical `HostLink` v2 wire frames.
pub fn parse_and_validate_frame(raw: &str) -> Result<HostLinkFrame, HostLinkError> {
    let value: Value = serde_json::from_str(raw)?;
    let frame_kind = value
        .as_object()
        .and_then(|obj| obj.get("frame"))
        .and_then(Value::as_str)
        .ok_or_else(|| {
            HostLinkError::Validation(
                "frame must be a JSON object with a string 'frame' field".into(),
            )
        })?;

    let frame = match frame_kind {
        "intent_req" => HostLinkFrame::IntentReq(serde_json::from_value(value)?),
        "intent_res" => HostLinkFrame::IntentRes(serde_json::from_value(value)?),
        "state_patch" => HostLinkFrame::StatePatch(Box::new(serde_json::from_value(value)?)),
        "telemetry" => HostLinkFrame::Telemetry(serde_json::from_value(value)?),
        other => return Err(HostLinkError::UnknownFrame(other.to_string())),
    };
    frame.validate()?;
    Ok(frame)
}

/// Parses and strictly validates an inbound `IntentRequest` JSON frame.
pub fn parse_and_validate_intent(raw: &str) -> Result<IntentRequest, HostLinkError> {
    match parse_and_validate_frame(raw)? {
        HostLinkFrame::IntentReq(req) => Ok(req),
        _ => Err(HostLinkError::Validation(
            "expected an 'intent_req' frame".to_string(),
        )),
    }
}

/// Validates and serializes any `HostLinkFrame` to canonical JSON.
pub fn encode_frame(frame: &HostLinkFrame) -> Result<String, HostLinkError> {
    frame.validate()?;
    Ok(serde_json::to_string(frame)?)
}

/// Validates and serializes a host-to-web frame (`IntentReply`, `StatePatch`, `TelemetryFrame`).
pub fn encode_host_to_web_frame(frame: &HostToWebFrame) -> Result<String, HostLinkError> {
    frame.validate()?;
    Ok(serde_json::to_string(frame)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_only_secrets_debug_redacts_raw_secret_values() {
        let secrets = WriteOnlySecrets {
            api_key: SecretPatch::Overwrite("super-secret-api-value".to_string()),
            cf_access_client_secret: SecretPatch::Overwrite("super-secret-cf-value".to_string()),
        };
        let debug_str = format!("{secrets:?}");
        assert!(!debug_str.contains("super-secret-api-value"));
        assert!(!debug_str.contains("super-secret-cf-value"));
        assert!(debug_str.contains("[REDACTED]"));
    }

    #[test]
    fn rejects_missing_required_fields_and_invalid_bounds() {
        let invalid_cases = [
            (
                "empty_notebook_reset",
                r#"{"frame":"state_patch","kind":"reset","generation":1,"domain":"notebook","patch":{}}"#,
            ),
            (
                "empty_capture_reset",
                r#"{"frame":"state_patch","kind":"reset","generation":1,"domain":"capture","patch":{}}"#,
            ),
            (
                "empty_playback_reset",
                r#"{"frame":"state_patch","kind":"reset","generation":1,"domain":"playback","patch":{}}"#,
            ),
            (
                "empty_vault_reset",
                r#"{"frame":"state_patch","kind":"reset","generation":1,"domain":"vault","patch":{}}"#,
            ),
            (
                "capture_telemetry_missing_lecture_id",
                r#"{"frame":"telemetry","kind":"capture","payload":{"captureState":"RECORDING","elapsedMs":100,"rmsDb":-20,"pendingChunks":0,"isSilenced":false}}"#,
            ),
            (
                "playback_telemetry_missing_lecture_id",
                r#"{"frame":"telemetry","kind":"playback","payload":{"positionMs":100,"durationMs":1000,"isPlaying":true,"speed":1.0}}"#,
            ),
            (
                "caption_telemetry_missing_lecture_id",
                r#"{"frame":"telemetry","kind":"caption","payload":{"text":"hi","timestampMs":100,"source":"live_audio"}}"#,
            ),
            (
                "save_anchor_missing_block_id",
                r#"{"frame":"intent_req","intentId":"op_anc","domain":"notebook","op":"notebook.saveAnchor","payload":{"lectureId":"l_1"}}"#,
            ),
            (
                "vault_delta_missing_nested_capability_key",
                r#"{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","patch":{"capabilities":{"cloudSync":false,"byokMode":true}}}"#,
            ),
            (
                "vault_delta_missing_nested_endpoint_key",
                r#"{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","patch":{"endpoint":{"baseUrl":"https://x.test/v1"}}}"#,
            ),
            (
                "vault_delta_missing_nested_preference_key",
                r#"{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","patch":{"preferences":{"summaryStyle":"auto"}}}"#,
            ),
            (
                "notebook_delta_missing_refinement_lecture_id",
                r#"{"frame":"state_patch","kind":"delta","generation":1,"domain":"notebook","patch":{"refinement":{"phase":"idle","label":"","progress":0}}}"#,
            ),
            (
                "blank_intent_id",
                r#"{"frame":"intent_req","intentId":"   ","domain":"vault","op":"vault.reset","payload":{}}"#,
            ),
            (
                "mismatched_domain_and_op",
                r#"{"frame":"intent_req","intentId":"op_1","domain":"capture","op":"vault.reset","payload":{}}"#,
            ),
            (
                "extra_field_on_vault_reset",
                r#"{"frame":"intent_req","intentId":"op_1","domain":"vault","op":"vault.reset","payload":{"extra":true}}"#,
            ),
            (
                "negative_mic_sensitivity",
                r#"{"frame":"intent_req","intentId":"op_1","domain":"vault","op":"vault.updatePreferences","payload":{"micSensitivity":-1}}"#,
            ),
            (
                "zero_playback_speed",
                r#"{"frame":"intent_req","intentId":"op_1","domain":"playback","op":"playback.setSpeed","payload":{"speed":0}}"#,
            ),
            (
                "refinement_progress_gt_1",
                r#"{"frame":"state_patch","kind":"delta","generation":1,"domain":"notebook","patch":{"refinement":{"lectureId":null,"phase":"deep_review","label":"Polishing","progress":1.1}}}"#,
            ),
            (
                "empty_write_only_secret_string",
                r#"{"frame":"intent_req","intentId":"op_1","domain":"vault","op":"vault.updateEndpoint","payload":{"config":{},"writeOnlySecrets":{"apiKey":""}}}"#,
            ),
            (
                "intent_res_ok_true_with_error",
                r#"{"frame":"intent_res","intentId":"op_1","ok":true,"error":{"code":"INTERNAL_ERROR","userMessage":"Oops"}}"#,
            ),
            (
                "intent_res_ok_true_with_null_error",
                r#"{"frame":"intent_res","intentId":"op_1","ok":true,"error":null}"#,
            ),
            (
                "state_patch_with_null_revision",
                r#"{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","revision":null,"patch":{}}"#,
            ),
        ];

        for (name, raw) in invalid_cases {
            let res = parse_and_validate_frame(raw);
            assert!(
                res.is_err(),
                "expected case '{name}' to be rejected, got {res:?}"
            );
        }

        // Custom summary prompt length bound (> 600 chars rejected, == 600 accepted)
        let ok_prompt = "a".repeat(600);
        let ok_json = format!(
            r#"{{"frame":"intent_req","intentId":"op_p1","domain":"vault","op":"vault.updatePreferences","payload":{{"customSummaryPrompt":"{ok_prompt}"}}}}"#
        );
        assert!(parse_and_validate_frame(&ok_json).is_ok());

        let too_long = "ă".repeat(601); // multibyte UTF-8: verify chars().count()
        let bad_json = format!(
            r#"{{"frame":"intent_req","intentId":"op_p2","domain":"vault","op":"vault.updatePreferences","payload":{{"customSummaryPrompt":"{too_long}"}}}}"#
        );
        assert!(parse_and_validate_frame(&bad_json).is_err());

        // Non-negative JSON Schema "number" accepts float ms from JS, rejects negative ms & non-integer micSensitivity
        let float_seek = r#"{"frame":"intent_req","intentId":"op_f1","domain":"playback","op":"playback.seek","payload":{"lectureId":"l_1","positionMs":18250.75}}"#;
        match parse_and_validate_intent(float_seek).expect("float ms accepted") {
            IntentRequest {
                op: IntentOp::PlaybackSeek(p),
                ..
            } => assert_eq!(p.position_ms, 18250),
            other => panic!("unexpected intent: {other:?}"),
        }
        let neg_seek = r#"{"frame":"intent_req","intentId":"op_f2","domain":"playback","op":"playback.seek","payload":{"lectureId":"l_1","positionMs":-0.5}}"#;
        assert!(parse_and_validate_frame(neg_seek).is_err());
        let float_mic = r#"{"frame":"intent_req","intentId":"op_f3","domain":"vault","op":"vault.updatePreferences","payload":{"micSensitivity":75.5}}"#;
        assert!(parse_and_validate_frame(float_mic).is_err());
    }
}
