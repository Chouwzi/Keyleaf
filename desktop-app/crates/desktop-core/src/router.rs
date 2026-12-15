//! 4-domain `HostLinkRouter` (`notebook`, `capture`, `playback`, `vault`) routing
//! `IntentRequest` -> `(IntentReply, Vec<StatePatch>)` with monotonic per-domain
//! generation counters and high-frequency `TelemetrySink` publishing.

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;

use crate::audio::{
    AudioError, NOISE_FLOOR_DB, PcmInputPort, PlaybackEngine, compute_rms_db, is_speech_active,
};
use crate::host_link::{
    AbnormalTerminationInfo, BlockDelta, CaptionSource, CaptionTelemetryPayload, CaptureDeltaPatch,
    CaptureProjection, CaptureState, CaptureTelemetryPayload, Course, DocumentProjection,
    EndpointConfig, EndpointHealthResult, ExportMode, HostCapabilities, HostDomain, HostErrorCode,
    HostLinkError, IntentOp, IntentReply, IntentRequest, Lecture, LectureStatus,
    NotebookDeltaPatch, PermissionStatus, PlaybackProjection, RefinementStatus, StatePatch,
    StatePatchBody, TelemetryFrame, VaultProjection, VaultStatus, parse_and_validate_intent,
};
use crate::storage::{StorageError, StorageSyncEngine};
use crate::vault::{CredentialVault, ResolvedSecrets, SecretStore, VaultError, VaultHealth};

pub const MSG_UNSUPPORTED_ASSISTANT: &str = "Assistant tools are not available on this device yet.";
pub const MSG_VAULT_CORRUPTED: &str = "Saved access credentials need to be re-entered.";
pub const MSG_ENTER_COURSE_NAME: &str = "Enter a course name.";
pub const MSG_COURSE_NOT_FOUND: &str = "That course could not be found.";
pub const MSG_SESSION_NOT_FOUND: &str = "That session could not be found.";
pub const MSG_BLOCK_NOT_FOUND: &str = "That note block could not be found.";
pub const MSG_STOP_BEFORE_DELETE_COURSE: &str = "Stop recording before deleting this course.";
pub const MSG_STOP_BEFORE_DELETE_SESSION: &str = "Stop recording before deleting this session.";
pub const MSG_RECORDING_IN_PROGRESS: &str = "Recording is already in progress.";
pub const MSG_NO_ACTIVE_RECORDING: &str = "No active recording matches this session.";
pub const MSG_ALLOW_MICROPHONE: &str = "Allow microphone access to start recording.";
pub const MSG_SOURCE_UNAVAILABLE: &str = "Selected audio source is not available.";
pub const MSG_CAPTURE_START_FAILED: &str = "Could not start recording on this device.";
pub const MSG_CAPTURE_STOP_FAILED: &str = "Could not stop recording on this device.";
pub const MSG_AUDIO_NOT_FOUND: &str = "Audio for that session could not be found.";
pub const MSG_SAVE_NOTE_FAILED: &str = "Could not save that note change.";
pub const MSG_INSERT_BLOCK_FAILED: &str = "Could not insert note block.";
pub const MSG_DELETE_BLOCK_FAILED: &str = "Could not remove note block.";
pub const MSG_COPY_NOTES_FAILED: &str = "Could not copy notes.";
pub const MSG_SAVE_NOTES_FAILED: &str = "Could not save notes.";
pub const MSG_COPIED: &str = "Copied";
pub const MSG_SAVED: &str = "Saved";
pub const MSG_INVALID_SPEED: &str = "Could not update playback speed.";
pub const MSG_ENTER_SERVER_ADDRESS: &str = "Enter a valid server address.";
pub const MSG_ENTER_FAST_NOTE_MODE: &str = "Enter a fast note mode name.";
pub const MSG_ENTER_ACCESS_KEY: &str = "Enter an access key to test the connection.";
pub const MSG_CONNECTION_FALLBACK: &str =
    "Could not reach server. Check the server address or connection.";
pub const MSG_INVALID_REQUEST: &str = "That request is not valid.";
pub const MSG_SAVE_PREFS_FAILED: &str = "Could not save your preferences.";
pub const MSG_SAVE_SETTINGS_FAILED: &str = "Could not save your settings.";

/// Exhaustive catalog of every user-facing message emitted by `HostLinkRouter`,
/// verified in tests against `contracts/lexicon/ux-rules.json` (zero jargon, zero emojis).
pub const ALL_ROUTER_USER_MESSAGES: &[&str] = &[
    MSG_UNSUPPORTED_ASSISTANT,
    MSG_VAULT_CORRUPTED,
    MSG_ENTER_COURSE_NAME,
    MSG_COURSE_NOT_FOUND,
    MSG_SESSION_NOT_FOUND,
    MSG_BLOCK_NOT_FOUND,
    MSG_STOP_BEFORE_DELETE_COURSE,
    MSG_STOP_BEFORE_DELETE_SESSION,
    MSG_RECORDING_IN_PROGRESS,
    MSG_NO_ACTIVE_RECORDING,
    MSG_ALLOW_MICROPHONE,
    MSG_SOURCE_UNAVAILABLE,
    MSG_CAPTURE_START_FAILED,
    MSG_CAPTURE_STOP_FAILED,
    MSG_AUDIO_NOT_FOUND,
    MSG_SAVE_NOTE_FAILED,
    MSG_INSERT_BLOCK_FAILED,
    MSG_DELETE_BLOCK_FAILED,
    MSG_COPY_NOTES_FAILED,
    MSG_SAVE_NOTES_FAILED,
    MSG_COPIED,
    MSG_SAVED,
    MSG_INVALID_SPEED,
    MSG_ENTER_SERVER_ADDRESS,
    MSG_ENTER_FAST_NOTE_MODE,
    MSG_ENTER_ACCESS_KEY,
    MSG_CONNECTION_FALLBACK,
    MSG_INVALID_REQUEST,
    MSG_SAVE_PREFS_FAILED,
    MSG_SAVE_SETTINGS_FAILED,
];

/// High-frequency telemetry sink isolated from cold durable `StatePatch` updates.
pub trait TelemetrySink: Send {
    fn emit(&mut self, frame: TelemetryFrame);
}

/// Simple in-memory `TelemetrySink` useful for tests and buffered emitters.
#[derive(Debug, Default, Clone)]
pub struct VecTelemetrySink {
    frames: Vec<TelemetryFrame>,
}

impl VecTelemetrySink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn frames(&self) -> &[TelemetryFrame] {
        &self.frames
    }

    pub fn drain(&mut self) -> Vec<TelemetryFrame> {
        std::mem::take(&mut self.frames)
    }
}

impl TelemetrySink for VecTelemetrySink {
    fn emit(&mut self, frame: TelemetryFrame) {
        self.frames.push(frame);
    }
}

/// Optional outbound endpoint health probe injected by desktop shells (e.g. `reqwest`).
pub trait EndpointProbe: Send {
    fn probe(&self, config: &EndpointConfig, secrets: &ResolvedSecrets) -> EndpointHealthResult;
}

/// Default offline probe validating server configuration without network dependencies.
#[derive(Debug, Default, Clone, Copy)]
pub struct OfflineEndpointProbe;

impl EndpointProbe for OfflineEndpointProbe {
    fn probe(&self, config: &EndpointConfig, secrets: &ResolvedSecrets) -> EndpointHealthResult {
        let base_url = config.base_url.trim();
        let valid_scheme = base_url.starts_with("https://") || base_url.starts_with("http://");
        let has_host = valid_scheme
            && base_url
                .split_once("://")
                .is_some_and(|(_, rest)| !rest.trim().is_empty() && !rest.starts_with('/'));
        if !has_host {
            return EndpointHealthResult {
                ok: false,
                latency_ms: 0,
                model: config.live_model.clone(),
                error: Some(Some(MSG_ENTER_SERVER_ADDRESS.to_string())),
            };
        }
        if config.live_model.trim().is_empty() {
            return EndpointHealthResult {
                ok: false,
                latency_ms: 0,
                model: String::new(),
                error: Some(Some(MSG_ENTER_FAST_NOTE_MODE.to_string())),
            };
        }
        if secrets.api_key().is_none_or(|k| k.trim().is_empty()) {
            return EndpointHealthResult {
                ok: false,
                latency_ms: 0,
                model: config.live_model.clone(),
                error: Some(Some(MSG_ENTER_ACCESS_KEY.to_string())),
            };
        }
        EndpointHealthResult {
            ok: true,
            latency_ms: 0,
            model: config.live_model.clone(),
            error: Some(None),
        }
    }
}

pub struct HostLinkRouter<S: SecretStore, P: PcmInputPort> {
    storage: StorageSyncEngine,
    vault: CredentialVault<S>,
    pcm_input: P,
    playback: PlaybackEngine,
    capabilities: HostCapabilities,
    endpoint_probe: Box<dyn EndpointProbe>,
    clock: Box<dyn Fn() -> i64 + Send>,
    notebook_gen: u64,
    capture_gen: u64,
    playback_gen: u64,
    vault_gen: u64,
    active_course_id: Option<String>,
    active_lecture_id: Option<String>,
    capture_lecture_id: Option<String>,
    capture_state: CaptureState,
    active_source_id: String,
    pending_chunks: u32,
    is_silenced: bool,
    capture_elapsed_ms: u64,
    capture_elapsed_base_ms: u64,
    capture_rms_db: f64,
    capture_speech_active: bool,
    permissions: PermissionStatus,
    last_abnormal_termination: Option<AbnormalTerminationInfo>,
    id_seq: u64,
}

impl<S: SecretStore, P: PcmInputPort> HostLinkRouter<S, P> {
    pub fn new(storage: StorageSyncEngine, vault: CredentialVault<S>, pcm_input: P) -> Self {
        let _ = storage.mark_interrupted_recordings_paused();
        let active_source_id = pcm_input
            .list_sources()
            .into_iter()
            .next()
            .map_or_else(|| "mic_default".to_string(), |s| s.id);
        Self {
            storage,
            vault,
            pcm_input,
            playback: PlaybackEngine::new(),
            capabilities: HostCapabilities::default(),
            endpoint_probe: Box::new(OfflineEndpointProbe),
            clock: Box::new(system_clock_ms),
            notebook_gen: 0,
            capture_gen: 0,
            playback_gen: 0,
            vault_gen: 0,
            active_course_id: None,
            active_lecture_id: None,
            capture_lecture_id: None,
            capture_state: CaptureState::Idle,
            active_source_id,
            pending_chunks: 0,
            is_silenced: false,
            capture_elapsed_ms: 0,
            capture_elapsed_base_ms: 0,
            capture_rms_db: NOISE_FLOOR_DB,
            capture_speech_active: false,
            permissions: PermissionStatus::default(),
            last_abnormal_termination: None,
            id_seq: 0,
        }
    }

    pub fn with_clock<F>(mut self, clock: F) -> Self
    where
        F: Fn() -> i64 + Send + 'static,
    {
        self.clock = Box::new(clock);
        self
    }

    pub fn with_capabilities(mut self, capabilities: HostCapabilities) -> Self {
        self.capabilities = capabilities;
        self
    }

    pub fn with_endpoint_probe(mut self, probe: Box<dyn EndpointProbe>) -> Self {
        self.endpoint_probe = probe;
        self
    }

    pub fn set_endpoint_probe(&mut self, probe: Box<dyn EndpointProbe>) {
        self.endpoint_probe = probe;
    }

    pub fn build_corrupted_vault_reset_patch(&mut self) -> StatePatch {
        self.make_vault_reset_with_health(VaultHealth::corrupted())
    }

    pub fn set_permissions(&mut self, permissions: PermissionStatus) {
        self.permissions = permissions;
    }

    pub fn set_last_abnormal_termination(&mut self, info: Option<AbnormalTerminationInfo>) {
        self.last_abnormal_termination = info;
    }

    /// Aligns the active capture timeline floor with a crash-recovered local audio file
    /// duration so resumed telemetry and note timestamps never lag behind audio on disk.
    ///
    /// Returns `true` when the active elapsed floor increased and callers should refresh
    /// downstream capture/notebook projections.
    pub fn sync_capture_elapsed_floor(&mut self, lecture_id: &str, min_elapsed_ms: u64) -> bool {
        if self.capture_state == CaptureState::Idle
            || self.capture_lecture_id.as_deref() != Some(lecture_id)
            || min_elapsed_ms <= self.capture_elapsed_ms
        {
            return false;
        }
        self.capture_elapsed_base_ms = self.capture_elapsed_base_ms.max(min_elapsed_ms);
        self.capture_elapsed_ms = self.capture_elapsed_ms.max(min_elapsed_ms);
        if let Ok(Some((lecture, _))) = self.storage.get_lecture(lecture_id)
            && self.capture_elapsed_ms > lecture.duration_ms
        {
            let _ = self.storage.update_lecture_status(
                lecture_id,
                lecture.status,
                None,
                self.capture_elapsed_ms,
            );
        }
        true
    }

    /// Aligns an idle interrupted lecture's stored `duration_ms` floor with a crash-recovered
    /// local audio file before finalizing it via `capture.stop`.
    ///
    /// Returns `true` when SQLite `duration_ms` was raised.
    pub fn sync_idle_lecture_duration_floor(
        &mut self,
        lecture_id: &str,
        min_duration_ms: u64,
    ) -> bool {
        if self.capture_state != CaptureState::Idle || min_duration_ms == 0 {
            return false;
        }
        let Ok(Some((lecture, _))) = self.storage.get_lecture(lecture_id) else {
            return false;
        };
        if !matches!(
            lecture.status,
            LectureStatus::Paused | LectureStatus::Recording
        ) || min_duration_ms <= lecture.duration_ms
        {
            return false;
        }
        self.storage
            .update_lecture_status(
                lecture_id,
                lecture.status,
                lecture.ended_at,
                min_duration_ms,
            )
            .is_ok()
    }

    /// Builds fresh `CaptureReset` and `NotebookReset` patches advancing both domain generations.
    pub fn build_capture_and_notebook_reset_patches(&mut self) -> Vec<StatePatch> {
        vec![self.make_capture_reset(), self.make_notebook_reset()]
    }

    pub fn storage(&self) -> &StorageSyncEngine {
        &self.storage
    }

    pub fn storage_mut(&mut self) -> &mut StorageSyncEngine {
        &mut self.storage
    }

    pub fn vault(&self) -> &CredentialVault<S> {
        &self.vault
    }

    pub fn vault_mut(&mut self) -> &mut CredentialVault<S> {
        &mut self.vault
    }

    pub fn pcm_input(&self) -> &P {
        &self.pcm_input
    }

    pub fn pcm_input_mut(&mut self) -> &mut P {
        &mut self.pcm_input
    }

    pub fn playback(&self) -> &PlaybackEngine {
        &self.playback
    }

    pub fn current_generation(&self, domain: HostDomain) -> u64 {
        match domain {
            HostDomain::Notebook => self.notebook_gen,
            HostDomain::Capture => self.capture_gen,
            HostDomain::Playback => self.playback_gen,
            HostDomain::Vault => self.vault_gen,
        }
    }

    fn next_generation(&mut self, domain: HostDomain) -> u64 {
        let slot = match domain {
            HostDomain::Notebook => &mut self.notebook_gen,
            HostDomain::Capture => &mut self.capture_gen,
            HostDomain::Playback => &mut self.playback_gen,
            HostDomain::Vault => &mut self.vault_gen,
        };
        *slot += 1;
        *slot
    }

    fn now_ms(&self) -> i64 {
        (self.clock)()
    }

    fn next_entity_id(&mut self, prefix: &str) -> String {
        self.id_seq += 1;
        format!("{prefix}_{}_{}", self.now_ms(), self.id_seq)
    }

    /// Parses and validates raw JSON into an `IntentRequest`, then dispatches it.
    pub fn handle_raw_json(
        &mut self,
        raw_json: &str,
    ) -> Result<(IntentReply, Vec<StatePatch>), HostLinkError> {
        let req = parse_and_validate_intent(raw_json)?;
        Ok(self.handle_intent(req))
    }

    /// Routes a validated `IntentRequest` across the 4 domains (`notebook`, `capture`,
    /// `playback`, `vault`), returning a correlated `IntentReply` and ordered `StatePatch`es.
    pub fn handle_intent(&mut self, request: IntentRequest) -> (IntentReply, Vec<StatePatch>) {
        if request.validate().is_err() {
            return (
                IntentReply::err(
                    request.intent_id,
                    HostErrorCode::ValidationError,
                    MSG_INVALID_REQUEST,
                ),
                Vec::new(),
            );
        }

        let intent_id = request.intent_id;
        match request.op {
            IntentOp::NotebookReady(_) => self.handle_notebook_ready(intent_id),
            IntentOp::NotebookSelectCourse(p) => {
                self.handle_notebook_select_course(intent_id, &p.course_id)
            }
            IntentOp::NotebookSaveCourse(p) => self.handle_notebook_save_course(intent_id, p),
            IntentOp::NotebookDeleteCourse(p) => {
                self.handle_notebook_delete_course(intent_id, &p.course_id)
            }
            IntentOp::NotebookSelectLecture(p) => {
                self.handle_notebook_select_lecture(intent_id, &p.lecture_id)
            }
            IntentOp::NotebookDeleteLecture(p) => {
                self.handle_notebook_delete_lecture(intent_id, &p.lecture_id)
            }
            IntentOp::NotebookRenameLecture(p) => {
                self.handle_notebook_rename_lecture(intent_id, &p.lecture_id, &p.title)
            }
            IntentOp::NotebookEditBlock(p) => self.handle_notebook_edit_block(intent_id, p),
            IntentOp::NotebookCreateBlock(p) => self.handle_notebook_create_block(intent_id, p),
            IntentOp::NotebookDeleteBlock(p) => self.handle_notebook_delete_block(intent_id, p),
            IntentOp::NotebookSearch(p) => self.handle_notebook_search(intent_id, &p.query),
            IntentOp::NotebookSearchTasks(_) => self.handle_notebook_search_tasks(intent_id),
            IntentOp::NotebookExportMarkdown(p) => {
                self.handle_notebook_export_markdown(intent_id, &p.lecture_id, p.mode)
            }
            IntentOp::NotebookSaveAnchor(p) => {
                self.handle_notebook_save_anchor(intent_id, &p.lecture_id, p.block_id.as_deref())
            }
            IntentOp::NotebookRunAssistant(_) => (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::UnsupportedCapability,
                    MSG_UNSUPPORTED_ASSISTANT,
                ),
                Vec::new(),
            ),

            IntentOp::CaptureStart(p) => self.handle_capture_start(intent_id, p),
            IntentOp::CapturePause(p) => self.handle_capture_pause(intent_id, &p.lecture_id),
            IntentOp::CaptureResume(p) => self.handle_capture_resume(intent_id, &p.lecture_id),
            IntentOp::CaptureStop(p) => self.handle_capture_stop(intent_id, &p.lecture_id),
            IntentOp::CaptureSelectSource(p) => {
                self.handle_capture_select_source(intent_id, &p.source_id)
            }
            IntentOp::CaptureRequestPermissions(_) => {
                self.handle_capture_request_permissions(intent_id)
            }

            IntentOp::PlaybackSeek(p) => {
                self.handle_playback_seek(intent_id, &p.lecture_id, p.position_ms)
            }
            IntentOp::PlaybackTogglePlayPause(p) => self.handle_playback_toggle(
                intent_id,
                p.lecture_id.as_ref().and_then(|inner| inner.as_deref()),
            ),
            IntentOp::PlaybackSetSpeed(p) => self.handle_playback_set_speed(
                intent_id,
                p.lecture_id.as_ref().and_then(|inner| inner.as_deref()),
                p.speed,
            ),

            IntentOp::VaultSetTheme(p) => self.handle_vault_set_theme(intent_id, p.theme),
            IntentOp::VaultUpdatePreferences(p) => {
                self.handle_vault_update_preferences(intent_id, p)
            }
            IntentOp::VaultUpdateEndpoint(p) => self.handle_vault_update_endpoint(intent_id, p),
            IntentOp::VaultTestEndpoint(p) => self.handle_vault_test_endpoint(intent_id, p),
            IntentOp::VaultReset(_) => self.handle_vault_reset(intent_id),
        }
    }

    // ========================================================================
    // High-Frequency Telemetry Helpers
    // ========================================================================

    pub fn build_capture_telemetry(&self) -> TelemetryFrame {
        TelemetryFrame::Capture(CaptureTelemetryPayload {
            lecture_id: self.capture_lecture_id.clone(),
            capture_state: self.capture_state,
            elapsed_ms: self.capture_elapsed_ms,
            rms_db: self.capture_rms_db,
            pending_chunks: self.pending_chunks,
            is_silenced: self.is_silenced,
            is_speech_active: Some(self.capture_speech_active),
        })
    }

    pub fn build_playback_telemetry(&self) -> TelemetryFrame {
        TelemetryFrame::Playback(self.playback.telemetry())
    }

    pub fn build_caption_telemetry(
        &self,
        lecture_id: Option<String>,
        line_id: Option<String>,
        speaker: Option<String>,
        text: String,
        timestamp_ms: u64,
        source: CaptionSource,
    ) -> TelemetryFrame {
        TelemetryFrame::Caption(CaptionTelemetryPayload {
            lecture_id,
            line_id: line_id.map(Some),
            speaker: speaker.map(Some),
            text,
            timestamp_ms,
            source,
        })
    }

    /// Polls one frame from `PcmInputPort` while actively recording, updates RMS dB and
    /// speech activity using host-owned `mic_sensitivity`, and emits a `TelemetryFrame`.
    pub fn poll_capture_telemetry(
        &mut self,
        sink: &mut dyn TelemetrySink,
    ) -> Result<Option<TelemetryFrame>, AudioError> {
        if self.capture_state != CaptureState::Recording {
            return Ok(None);
        }
        match self.pcm_input.poll_frame() {
            Ok(Some(frame)) => {
                let rms_db = compute_rms_db(&frame.samples);
                let sensitivity = self
                    .storage
                    .get_preferences()
                    .map(|p| p.mic_sensitivity)
                    .unwrap_or(75);
                self.capture_elapsed_ms = self
                    .capture_elapsed_base_ms
                    .saturating_add(frame.timestamp_ms)
                    .max(self.capture_elapsed_ms);
                self.capture_rms_db = rms_db;
                self.capture_speech_active = is_speech_active(rms_db, sensitivity);
                let telemetry = self.build_capture_telemetry();
                sink.emit(telemetry.clone());
                Ok(Some(telemetry))
            }
            Ok(None) => Ok(None),
            Err(AudioError::PermissionDenied) => {
                self.permissions.microphone_granted = false;
                Err(AudioError::PermissionDenied)
            }
            Err(err) => Err(err),
        }
    }

    // ========================================================================
    // Domain Projections & Reset Patch Builders
    // ========================================================================

    pub fn build_document_projection(&mut self) -> DocumentProjection {
        let courses = self.storage.list_courses().unwrap_or_default();
        let active_course_id = match &self.active_course_id {
            Some(saved) if courses.iter().any(|c| &c.id == saved) => Some(saved.clone()),
            _ => courses.first().map(|c| c.id.clone()),
        };
        self.active_course_id = active_course_id.clone();

        let lectures = self.storage.list_lectures(None).unwrap_or_default();
        let active_lecture_id = match &self.active_lecture_id {
            Some(saved) if lectures.iter().any(|l| &l.id == saved) => Some(saved.clone()),
            _ => active_course_id.as_ref().and_then(|cid| {
                lectures
                    .iter()
                    .find(|l| &l.course_id == cid)
                    .map(|l| l.id.clone())
            }),
        };
        self.active_lecture_id = active_lecture_id.clone();

        let (blocks, revision) = match &active_lecture_id {
            Some(lid) => {
                let rev = self
                    .storage
                    .get_lecture(lid)
                    .ok()
                    .flatten()
                    .map_or(0, |(_, r)| r);
                let blks = self
                    .storage
                    .list_blocks_with_replacement_history(lid)
                    .unwrap_or_default();
                (blks, rev)
            }
            None => (Vec::new(), 0),
        };

        DocumentProjection {
            courses,
            active_course_id,
            lectures,
            active_lecture_id: active_lecture_id.clone(),
            blocks,
            revision,
            qa_turns: Vec::new(),
            refinement: RefinementStatus::idle(active_lecture_id),
            search_query: None,
            search_hits: None,
        }
    }

    pub fn build_capture_projection(&self) -> CaptureProjection {
        let mut sources = self.pcm_input.list_sources();
        if sources.is_empty() {
            sources.push(crate::host_link::CaptureSourceOption {
                id: self.active_source_id.clone(),
                label: "Microphone".to_string(),
                kind: crate::host_link::CaptureSourceKind::Mic,
            });
        }
        CaptureProjection {
            lecture_id: self.capture_lecture_id.clone(),
            capture_state: self.capture_state,
            active_source_id: self.active_source_id.clone(),
            capture_sources: sources,
            pending_chunks: self.pending_chunks,
            is_silenced: self.is_silenced,
            permissions: self.permissions,
            last_abnormal_termination: self.last_abnormal_termination.clone().map(Some),
        }
    }

    pub fn build_playback_projection(&self) -> PlaybackProjection {
        let fallback_available = self
            .active_lecture_id
            .as_deref()
            .and_then(|lid| self.storage.get_lecture(lid).ok().flatten())
            .is_some_and(|(lecture, _)| !lecture.audio_path.trim().is_empty());
        self.playback.projection(fallback_available)
    }

    pub fn build_vault_projection_with_health(&self, health: VaultHealth) -> VaultProjection {
        let (theme, endpoint) = self.storage.get_theme_and_endpoint().unwrap_or_default();
        let preferences = self.storage.get_preferences().unwrap_or_default();
        self.vault
            .project_with_health(health, theme, endpoint, preferences, self.capabilities)
    }

    pub fn build_vault_projection(&self) -> VaultProjection {
        self.build_vault_projection_with_health(self.vault.health())
    }

    fn make_notebook_reset(&mut self) -> StatePatch {
        let projection = self.build_document_projection();
        let rev = projection.revision;
        let generation = self.next_generation(HostDomain::Notebook);
        StatePatch::new(
            generation,
            Some(rev),
            StatePatchBody::NotebookReset(projection),
        )
    }

    fn make_capture_reset(&mut self) -> StatePatch {
        let projection = self.build_capture_projection();
        let generation = self.next_generation(HostDomain::Capture);
        StatePatch::new(generation, None, StatePatchBody::CaptureReset(projection))
    }

    fn make_playback_reset(&mut self) -> StatePatch {
        let projection = self.build_playback_projection();
        let generation = self.next_generation(HostDomain::Playback);
        StatePatch::new(generation, None, StatePatchBody::PlaybackReset(projection))
    }

    fn make_vault_reset_with_health(&mut self, health: VaultHealth) -> StatePatch {
        let projection = self.build_vault_projection_with_health(health);
        let generation = self.next_generation(HostDomain::Vault);
        StatePatch::new(generation, None, StatePatchBody::VaultReset(projection))
    }

    fn make_vault_reset(&mut self) -> StatePatch {
        let health = self.vault.health();
        self.make_vault_reset_with_health(health)
    }

    fn is_capturing_lecture(&self, lecture_id: &str) -> bool {
        self.capture_state != CaptureState::Idle
            && self.capture_lecture_id.as_deref() == Some(lecture_id)
    }

    // ========================================================================
    // Notebook Handlers
    // ========================================================================

    fn handle_notebook_ready(&mut self, intent_id: String) -> (IntentReply, Vec<StatePatch>) {
        let patches = vec![
            self.make_notebook_reset(),
            self.make_capture_reset(),
            self.make_playback_reset(),
            self.make_vault_reset(),
        ];
        (IntentReply::ok(intent_id, None), patches)
    }

    fn handle_notebook_select_course(
        &mut self,
        intent_id: String,
        course_id: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        match self.storage.get_course(course_id) {
            Ok(Some(_)) => {
                self.active_course_id = Some(course_id.to_string());
                self.active_lecture_id = self
                    .storage
                    .list_lectures(Some(course_id))
                    .ok()
                    .and_then(|list| list.into_iter().next().map(|l| l.id));
                let patches = vec![self.make_notebook_reset(), self.make_playback_reset()];
                (IntentReply::ok(intent_id, None), patches)
            }
            Ok(None) => (
                IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_COURSE_NOT_FOUND),
                Vec::new(),
            ),
            Err(_) => (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_SAVE_NOTE_FAILED,
                ),
                Vec::new(),
            ),
        }
    }

    fn handle_notebook_save_course(
        &mut self,
        intent_id: String,
        payload: crate::host_link::SaveCoursePayload,
    ) -> (IntentReply, Vec<StatePatch>) {
        let title = payload.title.trim().to_string();
        if title.is_empty() {
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::ValidationError,
                    MSG_ENTER_COURSE_NAME,
                ),
                Vec::new(),
            );
        }
        if self.storage.has_outbox_op(&intent_id).unwrap_or(false) {
            return (IntentReply::ok(intent_id, None), Vec::new());
        }

        let now = self.now_ms();
        let color_hex = if payload.color_hex.trim().is_empty() {
            "#2563EB".to_string()
        } else {
            payload.color_hex.trim().to_string()
        };
        let glossary_hint = payload
            .glossary_hint
            .as_deref()
            .map_or_else(String::new, |s| s.trim().to_string());
        let existing_id = payload
            .id
            .as_ref()
            .and_then(|inner| inner.as_deref())
            .filter(|s| !s.trim().is_empty());

        let (course, is_new) = match existing_id {
            Some(id) => {
                let created_at = self
                    .storage
                    .get_course(id)
                    .ok()
                    .flatten()
                    .map_or(now, |c| c.created_at);
                (
                    Course {
                        id: id.to_string(),
                        title,
                        color_hex,
                        glossary_hint,
                        created_at,
                        updated_at: now,
                    },
                    false,
                )
            }
            None => {
                let id = self.next_entity_id("c");
                (
                    Course {
                        id,
                        title,
                        color_hex,
                        glossary_hint,
                        created_at: now,
                        updated_at: now,
                    },
                    true,
                )
            }
        };

        if self.storage.upsert_course(&course).is_err() {
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_SAVE_NOTE_FAILED,
                ),
                Vec::new(),
            );
        }
        let op_payload = serde_json::to_string(&course).unwrap_or_else(|_| "{}".to_string());
        let _ = self.storage.record_outbox_op(
            &intent_id,
            HostDomain::Notebook,
            "notebook.saveCourse",
            &op_payload,
            now,
        );

        if is_new {
            self.active_course_id = Some(course.id.clone());
            self.active_lecture_id = None;
        }
        let patches = vec![self.make_notebook_reset()];
        (
            IntentReply::ok(intent_id, Some(json!({ "courseId": course.id }))),
            patches,
        )
    }

    fn handle_notebook_delete_course(
        &mut self,
        intent_id: String,
        course_id: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.storage.has_outbox_op(&intent_id).unwrap_or(false) {
            return (IntentReply::ok(intent_id, None), Vec::new());
        }
        let lectures = self
            .storage
            .list_lectures(Some(course_id))
            .unwrap_or_default();
        if lectures.iter().any(|l| self.is_capturing_lecture(&l.id)) {
            let patches = vec![self.make_notebook_reset()];
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::Conflict,
                    MSG_STOP_BEFORE_DELETE_COURSE,
                ),
                patches,
            );
        }
        let mut stopped_playback = false;
        if let Some(playing_id) = self.playback.current_lecture_id()
            && lectures.iter().any(|l| l.id == playing_id)
        {
            self.playback.stop();
            stopped_playback = true;
        }
        if self.storage.delete_course(course_id).is_err() {
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_SAVE_NOTE_FAILED,
                ),
                Vec::new(),
            );
        }
        let now = self.now_ms();
        let _ = self.storage.record_outbox_op(
            &intent_id,
            HostDomain::Notebook,
            "notebook.deleteCourse",
            &json!({ "courseId": course_id }).to_string(),
            now,
        );
        if self.active_course_id.as_deref() == Some(course_id) {
            self.active_course_id = None;
            self.active_lecture_id = None;
        }
        let mut patches = vec![self.make_notebook_reset()];
        if stopped_playback {
            patches.push(self.make_playback_reset());
        }
        (IntentReply::ok(intent_id, None), patches)
    }

    fn handle_notebook_select_lecture(
        &mut self,
        intent_id: String,
        lecture_id: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        match self.storage.get_lecture(lecture_id) {
            Ok(Some((lecture, _))) => {
                self.active_course_id = Some(lecture.course_id);
                self.active_lecture_id = Some(lecture.id);
                let patches = vec![self.make_notebook_reset(), self.make_playback_reset()];
                (IntentReply::ok(intent_id, None), patches)
            }
            Ok(None) => (
                IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_SESSION_NOT_FOUND),
                Vec::new(),
            ),
            Err(_) => (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_SAVE_NOTE_FAILED,
                ),
                Vec::new(),
            ),
        }
    }

    fn handle_notebook_delete_lecture(
        &mut self,
        intent_id: String,
        lecture_id: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.storage.has_outbox_op(&intent_id).unwrap_or(false) {
            return (IntentReply::ok(intent_id, None), Vec::new());
        }
        if self.is_capturing_lecture(lecture_id) {
            let patches = vec![self.make_notebook_reset()];
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::Conflict,
                    MSG_STOP_BEFORE_DELETE_SESSION,
                ),
                patches,
            );
        }
        let mut stopped_playback = false;
        if self.playback.current_lecture_id() == Some(lecture_id) {
            self.playback.stop();
            stopped_playback = true;
        }
        if self.storage.delete_lecture(lecture_id).is_err() {
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_SAVE_NOTE_FAILED,
                ),
                Vec::new(),
            );
        }
        let now = self.now_ms();
        let _ = self.storage.record_outbox_op(
            &intent_id,
            HostDomain::Notebook,
            "notebook.deleteLecture",
            &json!({ "lectureId": lecture_id }).to_string(),
            now,
        );
        if self.active_lecture_id.as_deref() == Some(lecture_id) {
            self.active_lecture_id = None;
        }
        let mut patches = vec![self.make_notebook_reset()];
        if stopped_playback {
            patches.push(self.make_playback_reset());
        }
        (IntentReply::ok(intent_id, None), patches)
    }

    fn handle_notebook_rename_lecture(
        &mut self,
        intent_id: String,
        lecture_id: &str,
        title: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.storage.has_outbox_op(&intent_id).unwrap_or(false) {
            return (IntentReply::ok(intent_id, None), Vec::new());
        }
        let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
        if title.is_empty() {
            return (
                IntentReply::err(intent_id, HostErrorCode::ValidationError, MSG_INVALID_REQUEST),
                Vec::new(),
            );
        }
        let title: String = title.chars().take(120).collect();
        let title = title.trim_end().to_string();
        if title.is_empty() {
            return (
                IntentReply::err(intent_id, HostErrorCode::ValidationError, MSG_INVALID_REQUEST),
                Vec::new(),
            );
        }
        match self.storage.rename_lecture(lecture_id, &title) {
            Ok(true) => {}
            Ok(false) => {
                return (
                    IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_SESSION_NOT_FOUND),
                    Vec::new(),
                )
            }
            Err(_) => {
                return (
                    IntentReply::err(
                        intent_id,
                        HostErrorCode::InternalError,
                        MSG_SAVE_NOTE_FAILED,
                    ),
                    Vec::new(),
                )
            }
        }
        let now = self.now_ms();
        let _ = self.storage.record_outbox_op(
            &intent_id,
            HostDomain::Notebook,
            "notebook.renameLecture",
            &json!({ "lectureId": lecture_id, "title": title }).to_string(),
            now,
        );
        (IntentReply::ok(intent_id, None), vec![self.make_notebook_reset()])
    }

    fn handle_notebook_create_block(
        &mut self,
        intent_id: String,
        payload: crate::host_link::CreateBlockPayload,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.storage.has_outbox_op(&intent_id).unwrap_or(false) {
            return (IntentReply::ok(intent_id, None), Vec::new());
        }
        let block_id = self.next_entity_id("b");
        let after_block_id = payload
            .after_block_id
            .as_ref()
            .and_then(|inner| inner.as_deref())
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned);
        let code_lang = payload
            .code_lang
            .as_ref()
            .and_then(|inner| inner.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("plaintext"))
            .map(ToOwned::to_owned);
        let callout_kind = payload.callout_kind.flatten();
        let elapsed_ms = if self.capture_lecture_id.as_deref() == Some(payload.lecture_id.as_str())
        {
            self.capture_elapsed_ms
        } else {
            0
        };
        let now = self.now_ms();

        match self.storage.create_block_local(
            &payload.lecture_id,
            block_id,
            after_block_id.as_deref(),
            payload.block_type,
            payload.content_md,
            code_lang,
            callout_kind,
            elapsed_ms,
            elapsed_ms,
            now,
        ) {
            Ok((block, new_rev)) => {
                let op_payload = serde_json::to_string(&block).unwrap_or_else(|_| "{}".to_string());
                let _ = self.storage.record_outbox_op(
                    &intent_id,
                    HostDomain::Notebook,
                    "notebook.createBlock",
                    &op_payload,
                    now,
                );
                let delta = NotebookDeltaPatch {
                    lecture_id: Some(payload.lecture_id),
                    revision: Some(new_rev),
                    mutations: Some(vec![BlockDelta::Insert {
                        block: block.clone(),
                        after_block_id: Some(after_block_id),
                    }]),
                    ..Default::default()
                };
                let patch = StatePatch::new(
                    self.current_generation(HostDomain::Notebook),
                    Some(new_rev),
                    StatePatchBody::NotebookDelta(delta),
                );
                (
                    IntentReply::ok(
                        intent_id,
                        Some(json!({ "blockId": block.id, "revision": new_rev })),
                    ),
                    vec![patch],
                )
            }
            Err(StorageError::NotFound(_)) => (
                IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_SESSION_NOT_FOUND),
                vec![self.make_notebook_reset()],
            ),
            Err(StorageError::Conflict(_) | StorageError::SortKeyExhausted) => (
                IntentReply::err(intent_id, HostErrorCode::Conflict, MSG_INSERT_BLOCK_FAILED),
                vec![self.make_notebook_reset()],
            ),
            Err(_) => (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_INSERT_BLOCK_FAILED,
                ),
                Vec::new(),
            ),
        }
    }

    fn handle_notebook_edit_block(
        &mut self,
        intent_id: String,
        payload: crate::host_link::EditBlockPayload,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.storage.has_outbox_op(&intent_id).unwrap_or(false) {
            return (IntentReply::ok(intent_id, None), Vec::new());
        }
        let now = self.now_ms();
        match self.storage.edit_block_local(
            &payload.lecture_id,
            &payload.block_id,
            payload.block_type.flatten(),
            payload.content_md,
            payload.code_lang,
            now,
        ) {
            Ok((updated, new_rev)) => {
                let op_payload =
                    serde_json::to_string(&updated).unwrap_or_else(|_| "{}".to_string());
                let _ = self.storage.record_outbox_op(
                    &intent_id,
                    HostDomain::Notebook,
                    "notebook.editBlock",
                    &op_payload,
                    now,
                );
                let delta = NotebookDeltaPatch {
                    lecture_id: Some(payload.lecture_id),
                    revision: Some(new_rev),
                    mutations: Some(vec![BlockDelta::Update { block: updated }]),
                    ..Default::default()
                };
                let patch = StatePatch::new(
                    self.current_generation(HostDomain::Notebook),
                    Some(new_rev),
                    StatePatchBody::NotebookDelta(delta),
                );
                (
                    IntentReply::ok(intent_id, Some(json!({ "revision": new_rev }))),
                    vec![patch],
                )
            }
            Err(StorageError::NotFound(_)) => (
                IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_BLOCK_NOT_FOUND),
                vec![self.make_notebook_reset()],
            ),
            Err(_) => (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_SAVE_NOTE_FAILED,
                ),
                Vec::new(),
            ),
        }
    }

    fn handle_notebook_delete_block(
        &mut self,
        intent_id: String,
        payload: crate::host_link::DeleteBlockPayload,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.storage.has_outbox_op(&intent_id).unwrap_or(false) {
            return (IntentReply::ok(intent_id, None), Vec::new());
        }
        let now = self.now_ms();
        match self
            .storage
            .delete_block_local(&payload.lecture_id, &payload.block_id, now)
        {
            Ok(new_rev) => {
                let _ = self.storage.record_outbox_op(
                    &intent_id,
                    HostDomain::Notebook,
                    "notebook.deleteBlock",
                    &json!({ "lectureId": payload.lecture_id, "blockId": payload.block_id })
                        .to_string(),
                    now,
                );
                let delta = NotebookDeltaPatch {
                    lecture_id: Some(payload.lecture_id),
                    revision: Some(new_rev),
                    mutations: Some(vec![BlockDelta::Retract {
                        block_id: payload.block_id,
                        reason: None,
                        superseded_by: None,
                    }]),
                    ..Default::default()
                };
                let patch = StatePatch::new(
                    self.current_generation(HostDomain::Notebook),
                    Some(new_rev),
                    StatePatchBody::NotebookDelta(delta),
                );
                (
                    IntentReply::ok(intent_id, Some(json!({ "revision": new_rev }))),
                    vec![patch],
                )
            }
            Err(StorageError::NotFound(_)) => (
                IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_BLOCK_NOT_FOUND),
                vec![self.make_notebook_reset()],
            ),
            Err(_) => (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_DELETE_BLOCK_FAILED,
                ),
                Vec::new(),
            ),
        }
    }

    fn handle_notebook_search(
        &mut self,
        intent_id: String,
        query: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        let hits = self.storage.search_blocks(query, 40).unwrap_or_default();
        let delta = NotebookDeltaPatch {
            search_query: Some(query.to_string()),
            search_hits: Some(hits.clone()),
            ..Default::default()
        };
        let patch = StatePatch::new(
            self.current_generation(HostDomain::Notebook),
            None,
            StatePatchBody::NotebookDelta(delta),
        );
        (
            IntentReply::ok(intent_id, Some(json!({ "query": query, "hits": hits }))),
            vec![patch],
        )
    }

    fn handle_notebook_search_tasks(&self, intent_id: String) -> (IntentReply, Vec<StatePatch>) {
        match self.storage.search_task_blocks(200) {
            Ok(hits) => (
                IntentReply::ok(intent_id, Some(json!({ "hits": hits }))),
                Vec::new(),
            ),
            Err(_) => (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    "Could not search for tasks",
                ),
                Vec::new(),
            ),
        }
    }

    fn handle_notebook_export_markdown(
        &mut self,
        intent_id: String,
        lecture_id: &str,
        mode: ExportMode,
    ) -> (IntentReply, Vec<StatePatch>) {
        match self.storage.export_lecture_markdown(lecture_id) {
            Ok((title, content)) => {
                let message = match mode {
                    ExportMode::Clipboard => MSG_COPIED,
                    ExportMode::File => MSG_SAVED,
                };
                (
                    IntentReply::ok(
                        intent_id,
                        Some(json!({
                            "ok": true,
                            "mode": mode,
                            "title": title,
                            "content": content,
                            "message": message,
                        })),
                    ),
                    Vec::new(),
                )
            }
            Err(_) => {
                let msg = match mode {
                    ExportMode::Clipboard => MSG_COPY_NOTES_FAILED,
                    ExportMode::File => MSG_SAVE_NOTES_FAILED,
                };
                (
                    IntentReply::err(intent_id, HostErrorCode::NotFound, msg),
                    Vec::new(),
                )
            }
        }
    }

    fn handle_notebook_save_anchor(
        &mut self,
        intent_id: String,
        lecture_id: &str,
        block_id: Option<&str>,
    ) -> (IntentReply, Vec<StatePatch>) {
        match self.storage.save_anchor(lecture_id, block_id) {
            Ok(true) => (IntentReply::ok(intent_id, None), Vec::new()),
            Ok(false) => (
                IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_SESSION_NOT_FOUND),
                Vec::new(),
            ),
            Err(_) => (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_SAVE_NOTE_FAILED,
                ),
                Vec::new(),
            ),
        }
    }

    // ========================================================================
    // Capture Handlers
    // ========================================================================

    fn start_pcm_for_source(
        &mut self,
        intent_id: &str,
        selected_source: &str,
    ) -> Result<(), (IntentReply, Vec<StatePatch>)> {
        let sources = self.pcm_input.list_sources();
        if !sources.iter().any(|s| s.id == selected_source) {
            return Err((
                IntentReply::err(
                    intent_id.to_string(),
                    HostErrorCode::ValidationError,
                    MSG_SOURCE_UNAVAILABLE,
                ),
                Vec::new(),
            ));
        }

        if !self.permissions.microphone_granted {
            let patches = vec![self.make_capture_reset()];
            return Err((
                IntentReply::err(
                    intent_id.to_string(),
                    HostErrorCode::PermissionDenied,
                    MSG_ALLOW_MICROPHONE,
                ),
                patches,
            ));
        }

        if let Err(err) = self.pcm_input.start(selected_source) {
            let (code, msg) = match err {
                AudioError::PermissionDenied => {
                    self.permissions.microphone_granted = false;
                    (HostErrorCode::PermissionDenied, MSG_ALLOW_MICROPHONE)
                }
                AudioError::UnknownSource(_) => {
                    (HostErrorCode::ValidationError, MSG_SOURCE_UNAVAILABLE)
                }
                _ => (HostErrorCode::InternalError, MSG_CAPTURE_START_FAILED),
            };
            let patches = vec![self.make_capture_reset()];
            return Err((IntentReply::err(intent_id.to_string(), code, msg), patches));
        }

        self.active_source_id = selected_source.to_string();
        Ok(())
    }

    fn activate_capture_session(
        &mut self,
        intent_id: String,
        lecture: Lecture,
        elapsed_base_ms: u64,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.storage.upsert_lecture(&lecture).is_err() {
            let _ = self.pcm_input.stop();
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_CAPTURE_START_FAILED,
                ),
                vec![self.make_capture_reset()],
            );
        }

        self.playback.stop();
        let lecture_id = lecture.id;
        self.active_course_id = Some(lecture.course_id);
        self.active_lecture_id = Some(lecture_id.clone());
        self.capture_lecture_id = Some(lecture_id.clone());
        self.capture_state = CaptureState::Recording;
        self.is_silenced = false;
        self.capture_elapsed_base_ms = elapsed_base_ms;
        self.capture_elapsed_ms = elapsed_base_ms;
        self.capture_rms_db = NOISE_FLOOR_DB;
        self.capture_speech_active = false;

        let patches = vec![
            self.make_playback_reset(),
            self.make_capture_reset(),
            self.make_notebook_reset(),
        ];
        (
            IntentReply::ok(intent_id, Some(json!({ "lectureId": lecture_id }))),
            patches,
        )
    }

    fn handle_capture_start(
        &mut self,
        intent_id: String,
        payload: crate::host_link::CaptureStartPayload,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.capture_state != CaptureState::Idle {
            let patches = vec![self.make_capture_reset(), self.make_notebook_reset()];
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::Conflict,
                    MSG_RECORDING_IN_PROGRESS,
                ),
                patches,
            );
        }

        if self
            .storage
            .get_course(&payload.course_id)
            .ok()
            .flatten()
            .is_none()
        {
            return (
                IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_COURSE_NOT_FOUND),
                Vec::new(),
            );
        }

        let selected_source = payload
            .source_id
            .as_ref()
            .and_then(|inner| inner.as_deref())
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| self.active_source_id.clone());

        if let Err(err_res) = self.start_pcm_for_source(&intent_id, &selected_source) {
            return err_res;
        }

        let now = self.now_ms();
        let lecture_id = self.next_entity_id("l");
        let title = payload
            .title
            .as_ref()
            .and_then(|inner| inner.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| "Untitled Lecture".to_string());

        let lecture = Lecture {
            id: lecture_id.clone(),
            course_id: payload.course_id,
            title,
            started_at: now,
            ended_at: None,
            duration_ms: 0,
            audio_path: format!("recordings/{lecture_id}.ogg"),
            status: LectureStatus::Recording,
        };
        self.activate_capture_session(intent_id, lecture, 0)
    }

    fn handle_capture_pause(
        &mut self,
        intent_id: String,
        lecture_id: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.capture_state != CaptureState::Recording
            || self.capture_lecture_id.as_deref() != Some(lecture_id)
        {
            return (
                IntentReply::err(intent_id, HostErrorCode::Conflict, MSG_NO_ACTIVE_RECORDING),
                Vec::new(),
            );
        }
        self.capture_state = CaptureState::Paused;
        let _ = self.storage.update_lecture_status(
            lecture_id,
            LectureStatus::Paused,
            None,
            self.capture_elapsed_ms,
        );
        let patches = vec![self.make_capture_reset(), self.make_notebook_reset()];
        (IntentReply::ok(intent_id, None), patches)
    }

    fn handle_capture_resume(
        &mut self,
        intent_id: String,
        lecture_id: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        // Case A: Live in-memory unpause of the currently paused capture session.
        if self.capture_state == CaptureState::Paused
            && self.capture_lecture_id.as_deref() == Some(lecture_id)
        {
            self.capture_state = CaptureState::Recording;
            self.is_silenced = false;
            let _ = self.storage.update_lecture_status(
                lecture_id,
                LectureStatus::Recording,
                None,
                self.capture_elapsed_ms,
            );
            let patches = vec![self.make_capture_reset(), self.make_notebook_reset()];
            return (
                IntentReply::ok(intent_id, Some(json!({ "lectureId": lecture_id }))),
                patches,
            );
        }

        // Case A2: Idempotent resume / silenced-mic recovery for the actively recording session.
        if self.capture_state == CaptureState::Recording
            && self.capture_lecture_id.as_deref() == Some(lecture_id)
        {
            self.is_silenced = false;
            let patches = vec![self.make_capture_reset()];
            return (
                IntentReply::ok(intent_id, Some(json!({ "lectureId": lecture_id }))),
                patches,
            );
        }

        // Case C: Another recording/finalizing session is already active.
        if self.capture_state != CaptureState::Idle {
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::Conflict,
                    MSG_RECORDING_IN_PROGRESS,
                ),
                Vec::new(),
            );
        }

        // Case B: Reopen / continue an existing lecture while idle.
        let lecture = match self.storage.get_lecture(lecture_id) {
            Ok(Some((lecture, _))) => lecture,
            Ok(None) => {
                return (
                    IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_SESSION_NOT_FOUND),
                    Vec::new(),
                );
            }
            Err(_) => {
                return (
                    IntentReply::err(
                        intent_id,
                        HostErrorCode::InternalError,
                        MSG_CAPTURE_START_FAILED,
                    ),
                    Vec::new(),
                );
            }
        };

        let selected_source = self.active_source_id.clone();
        if let Err(err_res) = self.start_pcm_for_source(&intent_id, &selected_source) {
            return err_res;
        }

        let audio_path = if lecture.audio_path.trim().is_empty() {
            format!("recordings/{}.ogg", lecture.id)
        } else {
            lecture.audio_path
        };
        let elapsed_base_ms = lecture.duration_ms;
        let resumed_lecture = Lecture {
            ended_at: None,
            audio_path,
            status: LectureStatus::Recording,
            ..lecture
        };
        self.activate_capture_session(intent_id, resumed_lecture, elapsed_base_ms)
    }

    fn handle_capture_stop(
        &mut self,
        intent_id: String,
        lecture_id: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        let final_duration_ms = if self.is_capturing_lecture(lecture_id) {
            if self.pcm_input.stop().is_err() {
                return (
                    IntentReply::err(
                        intent_id,
                        HostErrorCode::InternalError,
                        MSG_CAPTURE_STOP_FAILED,
                    ),
                    vec![self.make_capture_reset()],
                );
            }
            let elapsed = self.capture_elapsed_ms;
            self.capture_state = CaptureState::Idle;
            self.capture_lecture_id = None;
            self.is_silenced = false;
            self.capture_elapsed_ms = 0;
            self.capture_elapsed_base_ms = 0;
            self.capture_speech_active = false;
            self.capture_rms_db = NOISE_FLOOR_DB;
            elapsed
        } else if self.capture_state == CaptureState::Idle
            && let Ok(Some((lecture, _))) = self.storage.get_lecture(lecture_id)
            && matches!(
                lecture.status,
                LectureStatus::Paused | LectureStatus::Recording
            )
        {
            lecture.duration_ms
        } else {
            return (
                IntentReply::err(intent_id, HostErrorCode::Conflict, MSG_NO_ACTIVE_RECORDING),
                Vec::new(),
            );
        };

        let now = self.now_ms();
        let _ = self.storage.update_lecture_status(
            lecture_id,
            LectureStatus::Completed,
            Some(now),
            final_duration_ms,
        );
        let patches = vec![
            self.make_capture_reset(),
            self.make_notebook_reset(),
            self.make_playback_reset(),
        ];
        (IntentReply::ok(intent_id, None), patches)
    }

    fn handle_capture_select_source(
        &mut self,
        intent_id: String,
        source_id: &str,
    ) -> (IntentReply, Vec<StatePatch>) {
        let sources = self.pcm_input.list_sources();
        if !sources.iter().any(|s| s.id == source_id) {
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::ValidationError,
                    MSG_SOURCE_UNAVAILABLE,
                ),
                Vec::new(),
            );
        }
        self.active_source_id = source_id.to_string();
        let delta = CaptureDeltaPatch {
            active_source_id: Some(self.active_source_id.clone()),
            ..Default::default()
        };
        let patch = StatePatch::new(
            self.current_generation(HostDomain::Capture),
            None,
            StatePatchBody::CaptureDelta(delta),
        );
        (IntentReply::ok(intent_id, None), vec![patch])
    }

    fn handle_capture_request_permissions(
        &mut self,
        intent_id: String,
    ) -> (IntentReply, Vec<StatePatch>) {
        let patches = vec![self.make_capture_reset()];
        (IntentReply::ok(intent_id, None), patches)
    }

    // ========================================================================
    // Playback Handlers
    // ========================================================================

    fn handle_playback_seek(
        &mut self,
        intent_id: String,
        lecture_id: &str,
        position_ms: u64,
    ) -> (IntentReply, Vec<StatePatch>) {
        let Some((lecture, _)) = self.storage.get_lecture(lecture_id).ok().flatten() else {
            return (
                IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_AUDIO_NOT_FOUND),
                Vec::new(),
            );
        };
        let outcome = self
            .playback
            .seek(&lecture.id, lecture.duration_ms, position_ms);
        let patches = vec![self.make_playback_reset()];
        (
            IntentReply::ok(
                intent_id,
                Some(json!({
                    "lectureId": outcome.lecture_id,
                    "positionMs": outcome.position_ms,
                    "preRollMs": outcome.pre_roll_ms,
                })),
            ),
            patches,
        )
    }

    fn handle_playback_toggle(
        &mut self,
        intent_id: String,
        lecture_id: Option<&str>,
    ) -> (IntentReply, Vec<StatePatch>) {
        match lecture_id.filter(|s| !s.trim().is_empty()) {
            None => {
                self.playback.stop();
                (
                    IntentReply::ok(intent_id, None),
                    vec![self.make_playback_reset()],
                )
            }
            Some(target_id) => {
                let duration_ms = if self.playback.current_lecture_id() == Some(target_id) {
                    None
                } else {
                    match self.storage.get_lecture(target_id).ok().flatten() {
                        Some((lecture, _)) => Some(lecture.duration_ms),
                        None => {
                            return (
                                IntentReply::err(
                                    intent_id,
                                    HostErrorCode::NotFound,
                                    MSG_AUDIO_NOT_FOUND,
                                ),
                                Vec::new(),
                            );
                        }
                    }
                };
                self.playback
                    .toggle_play_pause(Some(target_id), duration_ms);
                (
                    IntentReply::ok(intent_id, None),
                    vec![self.make_playback_reset()],
                )
            }
        }
    }

    fn handle_playback_set_speed(
        &mut self,
        intent_id: String,
        lecture_id: Option<&str>,
        speed: f64,
    ) -> (IntentReply, Vec<StatePatch>) {
        match self.playback.set_speed(lecture_id, speed) {
            Ok(clamped) => (
                IntentReply::ok(intent_id, Some(json!({ "speed": clamped }))),
                vec![self.make_playback_reset()],
            ),
            Err(_) => (
                IntentReply::err(intent_id, HostErrorCode::ValidationError, MSG_INVALID_SPEED),
                Vec::new(),
            ),
        }
    }

    // ========================================================================
    // Vault & Preferences Handlers
    // ========================================================================

    fn handle_vault_set_theme(
        &mut self,
        intent_id: String,
        theme: crate::host_link::AppTheme,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.storage.set_theme(theme).is_err() {
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_SAVE_SETTINGS_FAILED,
                ),
                Vec::new(),
            );
        }
        (
            IntentReply::ok(intent_id, None),
            vec![self.make_vault_reset()],
        )
    }

    fn handle_vault_update_preferences(
        &mut self,
        intent_id: String,
        patch: crate::host_link::StudioPreferencesPatch,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self.storage.update_preferences(&patch).is_err() {
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::ValidationError,
                    MSG_SAVE_PREFS_FAILED,
                ),
                Vec::new(),
            );
        }
        (
            IntentReply::ok(intent_id, None),
            vec![self.make_vault_reset()],
        )
    }

    fn handle_vault_update_endpoint(
        &mut self,
        intent_id: String,
        payload: crate::host_link::VaultUpdateEndpointPayload,
    ) -> (IntentReply, Vec<StatePatch>) {
        if self
            .storage
            .update_endpoint_config(&payload.config)
            .is_err()
        {
            return (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::InternalError,
                    MSG_SAVE_SETTINGS_FAILED,
                ),
                Vec::new(),
            );
        }

        let attempted_secret_edit = payload
            .write_only_secrets
            .as_ref()
            .is_some_and(crate::host_link::WriteOnlySecrets::has_any_edit);

        let health = match &payload.write_only_secrets {
            Some(secrets) => match self.vault.apply_patch(secrets) {
                Ok(health) => health,
                Err(VaultError::Validation(_)) => {
                    return (
                        IntentReply::err(
                            intent_id,
                            HostErrorCode::ValidationError,
                            MSG_INVALID_REQUEST,
                        ),
                        vec![self.make_vault_reset()],
                    );
                }
                Err(VaultError::Corrupted | VaultError::Unavailable(_)) => {
                    return (
                        IntentReply::err(
                            intent_id,
                            HostErrorCode::VaultCorrupted,
                            MSG_VAULT_CORRUPTED,
                        ),
                        vec![self.make_vault_reset_with_health(VaultHealth::corrupted())],
                    );
                }
            },
            None => self.vault.health(),
        };

        let patches = vec![self.make_vault_reset_with_health(health)];
        if attempted_secret_edit && health.vault_status == VaultStatus::Corrupted {
            (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::VaultCorrupted,
                    MSG_VAULT_CORRUPTED,
                ),
                patches,
            )
        } else {
            (IntentReply::ok(intent_id, None), patches)
        }
    }

    fn handle_vault_test_endpoint(
        &mut self,
        intent_id: String,
        payload: crate::host_link::VaultTestEndpointPayload,
    ) -> (IntentReply, Vec<StatePatch>) {
        let (_, stored_config) = self.storage.get_theme_and_endpoint().unwrap_or_default();
        let effective_config = match &payload.config {
            Some(patch) => stored_config.apply_patch(patch),
            None => stored_config,
        };
        let resolved_secrets = match self
            .vault
            .resolve_secrets(payload.write_only_secrets.as_ref())
        {
            Ok(secrets) => secrets,
            Err(VaultError::Corrupted | VaultError::Unavailable(_)) => {
                return (
                    IntentReply::err(
                        intent_id,
                        HostErrorCode::VaultCorrupted,
                        MSG_VAULT_CORRUPTED,
                    ),
                    vec![self.make_vault_reset_with_health(VaultHealth::corrupted())],
                );
            }
            Err(VaultError::Validation(_)) => {
                return (
                    IntentReply::err(
                        intent_id,
                        HostErrorCode::ValidationError,
                        MSG_INVALID_REQUEST,
                    ),
                    Vec::new(),
                );
            }
        };

        let result = self
            .endpoint_probe
            .probe(&effective_config, &resolved_secrets);
        let data = serde_json::to_value(&result).ok();
        (IntentReply::ok(intent_id, data), Vec::new())
    }

    fn handle_vault_reset(&mut self, intent_id: String) -> (IntentReply, Vec<StatePatch>) {
        let health = self.vault.reset();
        let patches = vec![self.make_vault_reset_with_health(health)];
        if health.vault_status == VaultStatus::Corrupted {
            (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::VaultCorrupted,
                    MSG_VAULT_CORRUPTED,
                ),
                patches,
            )
        } else {
            (IntentReply::ok(intent_id, None), patches)
        }
    }
}

fn system_clock_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicI64, Ordering};

    use super::*;
    use crate::audio::{NullPcmInputPort, PcmFrame};
    use crate::host_link::{
        AppTheme, BlockType, CaptureSelectSourcePayload, CaptureSourceKind, CaptureSourceOption,
        CaptureStartPayload, CreateBlockPayload, EditBlockPayload, EndpointConfigPatch,
        ExportMarkdownPayload, LectureIdPayload, NotebookReadyPayload, PlaybackSeekPayload,
        PlaybackSetSpeedPayload, RenameLecturePayload, RunAssistantPayload, SaveCoursePayload, SearchPayload, SearchTasksPayload,
        SecretPatch, StatePatchKind, StudioPreferencesPatch, VaultResetPayload,
        VaultSetThemePayload, VaultUpdateEndpointPayload, WriteOnlySecrets,
    };
    use crate::vault::InMemorySecretStore;

    struct QueuedPcmPort {
        sources: Vec<CaptureSourceOption>,
        frames: Vec<PcmFrame>,
        started: bool,
        next_start_error: Option<AudioError>,
    }

    impl PcmInputPort for QueuedPcmPort {
        fn list_sources(&self) -> Vec<CaptureSourceOption> {
            self.sources.clone()
        }

        fn start(&mut self, source_id: &str) -> Result<(), AudioError> {
            if let Some(err) = self.next_start_error.take() {
                return Err(err);
            }
            if !self.sources.iter().any(|s| s.id == source_id) {
                return Err(AudioError::UnknownSource(source_id.to_string()));
            }
            self.started = true;
            Ok(())
        }

        fn poll_frame(&mut self) -> Result<Option<PcmFrame>, AudioError> {
            if !self.started {
                return Err(AudioError::NotCapturing);
            }
            if self.frames.is_empty() {
                Ok(None)
            } else {
                Ok(Some(self.frames.remove(0)))
            }
        }

        fn stop(&mut self) -> Result<(), AudioError> {
            self.started = false;
            Ok(())
        }
    }

    fn make_test_router() -> HostLinkRouter<InMemorySecretStore, QueuedPcmPort> {
        let now = Arc::new(AtomicI64::new(1_700_000_000_000));
        let now_clone = Arc::clone(&now);
        let storage = StorageSyncEngine::open_in_memory().expect("in-memory storage");
        let vault = CredentialVault::new(InMemorySecretStore::new());
        let port = QueuedPcmPort {
            sources: vec![
                CaptureSourceOption {
                    id: "mic_default".to_string(),
                    label: "Microphone".to_string(),
                    kind: CaptureSourceKind::Mic,
                },
                CaptureSourceOption {
                    id: "system_audio".to_string(),
                    label: "System Audio".to_string(),
                    kind: CaptureSourceKind::System,
                },
            ],
            frames: vec![PcmFrame {
                samples: vec![0.25; 320],
                sample_rate_hz: 16_000,
                channels: 1,
                timestamp_ms: 4_200,
            }],
            started: false,
            next_start_error: None,
        };
        HostLinkRouter::new(storage, vault, port)
            .with_clock(move || now_clone.fetch_add(1_000, Ordering::SeqCst))
    }

    #[test]
    fn notebook_ready_emits_all_four_domain_resets_and_run_assistant_returns_unsupported() {
        let mut router = make_test_router();
        let (reply, patches) = router.handle_intent(IntentRequest::new(
            "op_ready_1",
            IntentOp::NotebookReady(NotebookReadyPayload::default()),
        ));
        assert!(reply.is_ok());
        assert_eq!(patches.len(), 4);
        assert_eq!(patches[0].domain(), HostDomain::Notebook);
        assert_eq!(patches[1].domain(), HostDomain::Capture);
        assert_eq!(patches[2].domain(), HostDomain::Playback);
        assert_eq!(patches[3].domain(), HostDomain::Vault);
        for p in &patches {
            assert_eq!(p.kind(), StatePatchKind::Reset);
            assert_eq!(p.generation, 1);
            assert!(p.validate().is_ok());
        }

        // notebook.runAssistant returns UNSUPPORTED_CAPABILITY with canonical copy
        let (ask_reply, ask_patches) = router.handle_intent(IntentRequest::new(
            "op_ask_1",
            IntentOp::NotebookRunAssistant(RunAssistantPayload::Ask {
                lecture_id: "l_1".to_string(),
                question: "Explain O(log n)".to_string(),
            }),
        ));
        assert!(!ask_reply.is_ok());
        assert!(ask_patches.is_empty());
        let err = ask_reply.error().expect("structured error");
        assert_eq!(err.code, HostErrorCode::UnsupportedCapability);
        assert_eq!(err.user_message, MSG_UNSUPPORTED_ASSISTANT);
    }

    #[test]
    fn notebook_rename_lecture_trims_caps_and_reports_not_found() {
        let mut router = make_test_router();
        let _ = router.handle_intent(IntentRequest::new(
            "op_ready",
            IntentOp::NotebookReady(NotebookReadyPayload::default()),
        ));
        let (course_reply, _) = router.handle_intent(IntentRequest::new(
            "op_course_1",
            IntentOp::NotebookSaveCourse(SaveCoursePayload {
                id: None,
                title: "Algorithms".to_string(),
                color_hex: "#2563EB".to_string(),
                glossary_hint: None,
            }),
        ));
        let course_id = course_reply.data().unwrap()["courseId"]
            .as_str()
            .unwrap()
            .to_string();
        let (start_reply, _) = router.handle_intent(IntentRequest::new(
            "op_cap_start",
            IntentOp::CaptureStart(CaptureStartPayload {
                course_id,
                title: Some(Some("Lecture 1".to_string())),
                source_id: None,
            }),
        ));
        let lecture_id = start_reply.data().unwrap()["lectureId"]
            .as_str()
            .unwrap()
            .to_string();

        // Whitespace is collapsed and long titles are capped at 120 chars.
        let long_title = format!("  {}  ", "x".repeat(200));
        let (reply, patches) = router.handle_intent(IntentRequest::new(
            "op_rename_1",
            IntentOp::NotebookRenameLecture(RenameLecturePayload {
                lecture_id: lecture_id.clone(),
                title: long_title,
            }),
        ));
        assert!(reply.is_ok());
        assert_eq!(patches.len(), 1);
        let (lecture, _) = router.storage().get_lecture(&lecture_id).unwrap().unwrap();
        assert_eq!(lecture.title.chars().count(), 120);
        assert!(!lecture.title.starts_with(' '));

        // A blank title is rejected as a validation error.
        let (empty_reply, _) = router.handle_intent(IntentRequest::new(
            "op_rename_2",
            IntentOp::NotebookRenameLecture(RenameLecturePayload {
                lecture_id: lecture_id.clone(),
                title: "   ".to_string(),
            }),
        ));
        assert!(!empty_reply.is_ok());

        // Unknown lecture ids report NOT_FOUND rather than a silent success.
        let (missing_reply, _) = router.handle_intent(IntentRequest::new(
            "op_rename_3",
            IntentOp::NotebookRenameLecture(RenameLecturePayload {
                lecture_id: "l_missing".to_string(),
                title: "Renamed".to_string(),
            }),
        ));
        assert!(!missing_reply.is_ok());
        assert_eq!(
            missing_reply.error().unwrap().code,
            HostErrorCode::NotFound
        );
    }

    #[test]
    fn end_to_end_four_domain_lifecycle_and_telemetry() {
        let mut router = make_test_router();
        let _ = router.handle_intent(IntentRequest::new(
            "op_ready",
            IntentOp::NotebookReady(NotebookReadyPayload::default()),
        ));

        // 1. Create course
        let (course_reply, course_patches) = router.handle_intent(IntentRequest::new(
            "op_course_1",
            IntentOp::NotebookSaveCourse(SaveCoursePayload {
                id: None,
                title: "Algorithms".to_string(),
                color_hex: "#2563EB".to_string(),
                glossary_hint: Some("Định lý".to_string()),
            }),
        ));
        assert!(course_reply.is_ok());
        assert_eq!(course_patches.len(), 1);
        assert_eq!(course_patches[0].generation, 2);
        let course_id = course_reply.data().unwrap()["courseId"]
            .as_str()
            .unwrap()
            .to_string();

        // 2. Select capture source & start capture
        let (src_reply, src_patches) = router.handle_intent(IntentRequest::new(
            "op_src_1",
            IntentOp::CaptureSelectSource(CaptureSelectSourcePayload {
                source_id: "system_audio".to_string(),
            }),
        ));
        assert!(src_reply.is_ok());
        assert_eq!(src_patches[0].kind(), StatePatchKind::Delta);

        let (start_reply, start_patches) = router.handle_intent(IntentRequest::new(
            "op_cap_start",
            IntentOp::CaptureStart(CaptureStartPayload {
                course_id,
                title: Some(Some("Lecture 1".to_string())),
                source_id: None,
            }),
        ));
        assert!(start_reply.is_ok());
        assert_eq!(start_patches.len(), 3);
        let lecture_id = start_reply.data().unwrap()["lectureId"]
            .as_str()
            .unwrap()
            .to_string();

        // Poll high-frequency capture telemetry
        let mut sink = VecTelemetrySink::new();
        let telemetry = router
            .poll_capture_telemetry(&mut sink)
            .expect("poll telemetry")
            .expect("frame emitted");
        assert_eq!(sink.frames().len(), 1);
        assert!(telemetry.validate().is_ok());
        match telemetry {
            TelemetryFrame::Capture(payload) => {
                assert_eq!(payload.elapsed_ms, 4_200);
                assert_eq!(payload.is_speech_active, Some(true));
            }
            _ => panic!("expected capture telemetry"),
        }

        // 3. Create, edit, search, and export blocks
        let (create_reply, _) = router.handle_intent(IntentRequest::new(
            "op_blk_1",
            IntentOp::NotebookCreateBlock(CreateBlockPayload {
                lecture_id: lecture_id.clone(),
                after_block_id: None,
                block_type: BlockType::Paragraph,
                content_md: "Định lý Master cho đệ quy".to_string(),
                code_lang: None,
                callout_kind: None,
            }),
        ));
        assert!(create_reply.is_ok());
        let block_id = create_reply.data().unwrap()["blockId"]
            .as_str()
            .unwrap()
            .to_string();

        let task_markdown = "Định lý Master mở rộng\n- [ ] Prepare exam notes";
        let (edit_reply, edit_patches) = router.handle_intent(IntentRequest::new(
            "op_blk_edit",
            IntentOp::NotebookEditBlock(EditBlockPayload {
                lecture_id: lecture_id.clone(),
                block_id: block_id.clone(),
                block_type: None,
                content_md: task_markdown.to_string(),
                code_lang: Some(None),
            }),
        ));
        assert!(edit_reply.is_ok());
        assert_eq!(edit_patches[0].kind(), StatePatchKind::Delta);

        let (search_reply, _) = router.handle_intent(IntentRequest::new(
            "op_search",
            IntentOp::NotebookSearch(SearchPayload {
                query: "dinh ly master".to_string(),
            }),
        ));
        assert!(search_reply.is_ok());
        assert_eq!(
            search_reply.data().unwrap()["hits"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        let (task_reply, task_patches) = router.handle_intent(IntentRequest::new(
            "op_search_tasks",
            IntentOp::NotebookSearchTasks(SearchTasksPayload {}),
        ));
        assert!(task_reply.is_ok());
        assert!(task_patches.is_empty());
        let task_hits = task_reply.data().unwrap()["hits"].as_array().unwrap();
        assert_eq!(task_hits.len(), 1);
        assert_eq!(task_hits[0]["blockId"], block_id);
        assert_eq!(task_hits[0]["snippet"], task_markdown);

        let (exp_reply, _) = router.handle_intent(IntentRequest::new(
            "op_export",
            IntentOp::NotebookExportMarkdown(ExportMarkdownPayload {
                lecture_id: lecture_id.clone(),
                mode: ExportMode::Clipboard,
            }),
        ));
        assert!(exp_reply.is_ok());
        assert!(
            exp_reply.data().unwrap()["content"]
                .as_str()
                .unwrap()
                .contains("Định lý Master mở rộng")
        );

        // 4. Pause, resume, stop capture & test playback
        let (pause_reply, _) = router.handle_intent(IntentRequest::new(
            "op_cap_pause",
            IntentOp::CapturePause(LectureIdPayload {
                lecture_id: lecture_id.clone(),
            }),
        ));
        assert!(pause_reply.is_ok());

        let (resume_reply, _) = router.handle_intent(IntentRequest::new(
            "op_cap_resume",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: lecture_id.clone(),
            }),
        ));
        assert!(resume_reply.is_ok());

        let (stop_reply, _) = router.handle_intent(IntentRequest::new(
            "op_cap_stop",
            IntentOp::CaptureStop(LectureIdPayload {
                lecture_id: lecture_id.clone(),
            }),
        ));
        assert!(stop_reply.is_ok());

        let (seek_reply, _) = router.handle_intent(IntentRequest::new(
            "op_pb_seek",
            IntentOp::PlaybackSeek(PlaybackSeekPayload {
                lecture_id: lecture_id.clone(),
                position_ms: 1_500,
            }),
        ));
        assert!(seek_reply.is_ok());
        assert_eq!(seek_reply.data().unwrap()["preRollMs"], 1_420);

        let (speed_reply, _) = router.handle_intent(IntentRequest::new(
            "op_pb_speed",
            IntentOp::PlaybackSetSpeed(PlaybackSetSpeedPayload {
                lecture_id: Some(Some(lecture_id)),
                speed: 1.75,
            }),
        ));
        assert!(speed_reply.is_ok());
        assert_eq!(speed_reply.data().unwrap()["speed"], 1.75);

        // 5. Vault theme, preferences, endpoint partial-secret update & reset
        let (theme_reply, _) = router.handle_intent(IntentRequest::new(
            "op_theme",
            IntentOp::VaultSetTheme(VaultSetThemePayload {
                theme: AppTheme::Dark,
            }),
        ));
        assert!(theme_reply.is_ok());

        let (pref_reply, _) = router.handle_intent(IntentRequest::new(
            "op_prefs",
            IntentOp::VaultUpdatePreferences(StudioPreferencesPatch {
                mic_sensitivity: Some(82),
                ..Default::default()
            }),
        ));
        assert!(pref_reply.is_ok());

        let (ep_reply, ep_patches) = router.handle_intent(IntentRequest::new(
            "op_ep",
            IntentOp::VaultUpdateEndpoint(VaultUpdateEndpointPayload {
                config: EndpointConfigPatch {
                    base_url: Some("https://notes.example.com/v1".to_string()),
                    live_model: Some("fast-v1".to_string()),
                    ..Default::default()
                },
                write_only_secrets: Some(WriteOnlySecrets {
                    api_key: SecretPatch::Overwrite("top-secret-key".to_string()),
                    cf_access_client_secret: SecretPatch::Preserve,
                }),
            }),
        ));
        assert!(ep_reply.is_ok());
        let serialized_patch =
            serde_json::to_string(&ep_patches[0]).expect("serialize vault patch");
        assert!(!serialized_patch.contains("top-secret-key"));

        let (reset_reply, reset_patches) = router.handle_intent(IntentRequest::new(
            "op_vreset",
            IntentOp::VaultReset(VaultResetPayload {}),
        ));
        assert!(reset_reply.is_ok());
        if let StatePatchBody::VaultReset(proj) = &reset_patches[0].body {
            assert!(!proj.has_api_key);
            assert_eq!(proj.theme, AppTheme::Dark);
            assert_eq!(proj.preferences.mic_sensitivity, 82);
        } else {
            panic!("expected VaultReset");
        }
    }

    #[test]
    fn null_pcm_port_works_seamlessly_with_router() {
        let mut router = HostLinkRouter::new(
            StorageSyncEngine::open_in_memory().unwrap(),
            CredentialVault::new(InMemorySecretStore::new()),
            NullPcmInputPort::default(),
        );
        let (reply, patches) = router.handle_intent(IntentRequest::new(
            "op_ready_null",
            IntentOp::NotebookReady(NotebookReadyPayload::default()),
        ));
        assert!(reply.is_ok());
        assert_eq!(patches.len(), 4);
    }

    #[test]
    fn vault_test_endpoint_supports_ephemeral_overrides_without_mutating_vault() {
        let mut router = make_test_router();

        // Missing server address yields clean jargon-free error
        let (bad_reply, bad_patches) = router.handle_intent(IntentRequest::new(
            "op_test_ep_1",
            IntentOp::VaultTestEndpoint(crate::host_link::VaultTestEndpointPayload::default()),
        ));
        assert!(bad_reply.is_ok());
        assert!(bad_patches.is_empty());
        assert_eq!(bad_reply.data().unwrap()["ok"], false);
        assert_eq!(bad_reply.data().unwrap()["error"], MSG_ENTER_SERVER_ADDRESS);

        // Ephemeral valid overrides succeed without persisting secrets or endpoint config
        let (ok_reply, _) = router.handle_intent(IntentRequest::new(
            "op_test_ep_2",
            IntentOp::VaultTestEndpoint(crate::host_link::VaultTestEndpointPayload {
                config: Some(EndpointConfigPatch {
                    base_url: Some("https://notes.example.com/v1".to_string()),
                    live_model: Some("fast-v1".to_string()),
                    ..Default::default()
                }),
                write_only_secrets: Some(WriteOnlySecrets {
                    api_key: SecretPatch::Overwrite("ephemeral-key-do-not-save".to_string()),
                    cf_access_client_secret: SecretPatch::Preserve,
                }),
            }),
        ));
        assert!(ok_reply.is_ok());
        assert_eq!(ok_reply.data().unwrap()["ok"], true);
        let reply_json = serde_json::to_string(&ok_reply).unwrap();
        assert!(!reply_json.contains("ephemeral-key-do-not-save"));
        assert!(!router.vault().health().has_api_key);
        assert_eq!(
            router
                .storage()
                .get_theme_and_endpoint()
                .unwrap()
                .1
                .base_url,
            ""
        );
    }

    #[test]
    fn vault_write_delete_and_unavailable_read_failures_emit_corrupted_reply_and_patch_preserving_prefs()
     {
        use crate::vault::SecretStoreError;

        #[derive(Default)]
        struct FaultySecretStore {
            inner: InMemorySecretStore,
            fail_writes: bool,
            fail_reads_unavailable: bool,
        }

        impl SecretStore for FaultySecretStore {
            fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError> {
                if self.fail_reads_unavailable {
                    return Err(SecretStoreError::Unavailable("keychain locked".to_string()));
                }
                self.inner.get(key)
            }

            fn set(&mut self, key: &str, value: &str) -> Result<(), SecretStoreError> {
                if self.fail_writes {
                    return Err(SecretStoreError::Unavailable("keychain locked".to_string()));
                }
                self.inner.set(key, value)
            }

            fn delete(&mut self, key: &str) -> Result<(), SecretStoreError> {
                if self.fail_writes {
                    return Err(SecretStoreError::Unavailable("keychain locked".to_string()));
                }
                self.inner.delete(key)
            }
        }

        let mut store = FaultySecretStore::default();
        store
            .set(crate::vault::SECRET_KEY_API_KEY, "existing-secret")
            .expect("seed secret");
        let mut router = HostLinkRouter::new(
            StorageSyncEngine::open_in_memory().unwrap(),
            CredentialVault::new(store),
            NullPcmInputPort::default(),
        );

        // Save non-secret StudioPreferences before triggering vault failures
        let (pref_reply, _) = router.handle_intent(IntentRequest::new(
            "op_pref_keep",
            IntentOp::VaultUpdatePreferences(StudioPreferencesPatch {
                mic_sensitivity: Some(91),
                ..Default::default()
            }),
        ));
        assert!(pref_reply.is_ok());

        // 1. Reads succeed, writes/deletes fail: Clear (revocation) MUST fail with VAULT_CORRUPTED + corrupted VaultReset
        router.vault_mut().store_mut().fail_writes = true;
        let (clear_reply, clear_patches) = router.handle_intent(IntentRequest::new(
            "op_clear_fail",
            IntentOp::VaultUpdateEndpoint(VaultUpdateEndpointPayload {
                config: EndpointConfigPatch::default(),
                write_only_secrets: Some(WriteOnlySecrets {
                    api_key: SecretPatch::Clear,
                    cf_access_client_secret: SecretPatch::Preserve,
                }),
            }),
        ));
        assert_eq!(
            clear_reply.error().expect("clear must fail").code,
            HostErrorCode::VaultCorrupted
        );
        assert_eq!(clear_patches.len(), 1);
        match &clear_patches[0].body {
            StatePatchBody::VaultReset(proj) => {
                assert_eq!(proj.vault_status, VaultStatus::Corrupted);
                assert!(!proj.has_api_key);
                assert_eq!(proj.preferences.mic_sensitivity, 91);
            }
            other => panic!("expected VaultReset, got {other:?}"),
        }

        // 2. Overwrite while writes fail MUST also fail with VAULT_CORRUPTED + corrupted VaultReset
        let (overwrite_reply, overwrite_patches) = router.handle_intent(IntentRequest::new(
            "op_overwrite_fail",
            IntentOp::VaultUpdateEndpoint(VaultUpdateEndpointPayload {
                config: EndpointConfigPatch::default(),
                write_only_secrets: Some(WriteOnlySecrets {
                    api_key: SecretPatch::Overwrite("new-secret".to_string()),
                    cf_access_client_secret: SecretPatch::Preserve,
                }),
            }),
        ));
        assert_eq!(
            overwrite_reply.error().expect("overwrite must fail").code,
            HostErrorCode::VaultCorrupted
        );
        match &overwrite_patches[0].body {
            StatePatchBody::VaultReset(proj) => {
                assert_eq!(proj.vault_status, VaultStatus::Corrupted);
                assert!(!proj.has_api_key);
                assert_eq!(proj.preferences.mic_sensitivity, 91);
            }
            other => panic!("expected VaultReset, got {other:?}"),
        }

        // 3. vault.reset while deletes fail MUST emit VAULT_CORRUPTED + corrupted VaultReset (no contradictory "ok")
        let (reset_reply, reset_patches) = router.handle_intent(IntentRequest::new(
            "op_reset_fail",
            IntentOp::VaultReset(VaultResetPayload {}),
        ));
        assert_eq!(
            reset_reply.error().expect("reset must fail").code,
            HostErrorCode::VaultCorrupted
        );
        match &reset_patches[0].body {
            StatePatchBody::VaultReset(proj) => {
                assert_eq!(proj.vault_status, VaultStatus::Corrupted);
                assert!(!proj.has_api_key);
                assert_eq!(proj.preferences.mic_sensitivity, 91);
            }
            other => panic!("expected VaultReset, got {other:?}"),
        }

        // 4. vault.testEndpoint when SecretStore::get returns Unavailable MUST return VAULT_CORRUPTED + corrupted VaultReset
        router.vault_mut().store_mut().fail_reads_unavailable = true;
        let (test_reply, test_patches) = router.handle_intent(IntentRequest::new(
            "op_test_unavail",
            IntentOp::VaultTestEndpoint(crate::host_link::VaultTestEndpointPayload::default()),
        ));
        assert_eq!(
            test_reply.error().expect("test must fail").code,
            HostErrorCode::VaultCorrupted
        );
        assert_eq!(test_patches.len(), 1);
        match &test_patches[0].body {
            StatePatchBody::VaultReset(proj) => {
                assert_eq!(proj.vault_status, VaultStatus::Corrupted);
                assert_eq!(proj.preferences.mic_sensitivity, 91);
            }
            other => panic!("expected VaultReset, got {other:?}"),
        }
    }

    #[test]
    fn capture_resume_reopens_completed_lecture_continues_elapsed_ms_and_persists_combined_duration()
     {
        let mut router = make_test_router();
        // Start with a 12_000 ms frame for session 1
        router.pcm_input_mut().frames = vec![PcmFrame {
            samples: vec![0.25; 320],
            sample_rate_hz: 16_000,
            channels: 1,
            timestamp_ms: 12_000,
        }];

        let (course_reply, _) = router.handle_intent(IntentRequest::new(
            "op_c_resume",
            IntentOp::NotebookSaveCourse(SaveCoursePayload {
                id: None,
                title: "Compilers".to_string(),
                color_hex: "#2563EB".to_string(),
                glossary_hint: None,
            }),
        ));
        let course_id = course_reply.data().unwrap()["courseId"]
            .as_str()
            .unwrap()
            .to_string();

        let (start_reply, _) = router.handle_intent(IntentRequest::new(
            "op_start_1",
            IntentOp::CaptureStart(CaptureStartPayload {
                course_id: course_id.clone(),
                title: Some(Some("Parsing".to_string())),
                source_id: None,
            }),
        ));
        assert!(start_reply.is_ok());
        let lecture_id = start_reply.data().unwrap()["lectureId"]
            .as_str()
            .unwrap()
            .to_string();

        let mut sink = VecTelemetrySink::new();
        let t1 = router
            .poll_capture_telemetry(&mut sink)
            .expect("poll session 1")
            .expect("frame 1");
        match t1 {
            TelemetryFrame::Capture(p) => assert_eq!(p.elapsed_ms, 12_000),
            _ => panic!("expected capture telemetry"),
        }

        // Create a note block and anchor so we verify reopen preserves revision, blocks, and anchor
        let (blk1_reply, _) = router.handle_intent(IntentRequest::new(
            "op_blk_s1",
            IntentOp::NotebookCreateBlock(CreateBlockPayload {
                lecture_id: lecture_id.clone(),
                after_block_id: None,
                block_type: BlockType::Paragraph,
                content_md: "LL(1) grammars".to_string(),
                code_lang: None,
                callout_kind: None,
            }),
        ));
        let blk1_id = blk1_reply.data().unwrap()["blockId"]
            .as_str()
            .unwrap()
            .to_string();
        let (anchor_reply, _) = router.handle_intent(IntentRequest::new(
            "op_anchor_s1",
            IntentOp::NotebookSaveAnchor(crate::host_link::SaveAnchorPayload {
                lecture_id: lecture_id.clone(),
                block_id: Some(blk1_id.clone()),
            }),
        ));
        assert!(anchor_reply.is_ok());

        let (stop1_reply, _) = router.handle_intent(IntentRequest::new(
            "op_stop_1",
            IntentOp::CaptureStop(LectureIdPayload {
                lecture_id: lecture_id.clone(),
            }),
        ));
        assert!(stop1_reply.is_ok());

        let (completed, rev_before) = router
            .storage()
            .get_lecture(&lecture_id)
            .unwrap()
            .expect("completed lecture");
        assert_eq!(completed.status, LectureStatus::Completed);
        assert!(completed.ended_at.is_some());
        assert_eq!(completed.duration_ms, 12_000);
        assert_eq!(rev_before, 1);

        // Start playback so we verify resuming capture stops playback cleanly
        let (pb_reply, _) = router.handle_intent(IntentRequest::new(
            "op_pb_play",
            IntentOp::PlaybackTogglePlayPause(crate::host_link::PlaybackTogglePlayPausePayload {
                lecture_id: Some(Some(lecture_id.clone())),
            }),
        ));
        assert!(pb_reply.is_ok());
        assert!(router.build_playback_projection().is_playing);

        // Reopen completed lecture via capture.resume while Idle
        let (reopen_reply, reopen_patches) = router.handle_intent(IntentRequest::new(
            "op_reopen",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: lecture_id.clone(),
            }),
        ));
        assert!(reopen_reply.is_ok(), "reopen failed: {reopen_reply:?}");
        assert_eq!(
            reopen_reply.data().unwrap()["lectureId"].as_str(),
            Some(lecture_id.as_str())
        );
        assert_eq!(reopen_patches.len(), 3);
        assert_eq!(reopen_patches[0].domain(), HostDomain::Playback);
        assert_eq!(reopen_patches[1].domain(), HostDomain::Capture);
        assert_eq!(reopen_patches[2].domain(), HostDomain::Notebook);
        assert!(!router.build_playback_projection().is_playing);
        assert!(router.pcm_input().started);

        let (reopened, rev_after) = router
            .storage()
            .get_lecture(&lecture_id)
            .unwrap()
            .expect("reopened lecture");
        assert_eq!(reopened.status, LectureStatus::Recording);
        assert_eq!(reopened.ended_at, None);
        assert_eq!(reopened.duration_ms, 12_000);
        assert_eq!(rev_after, rev_before);
        assert_eq!(
            router.storage().get_anchor(&lecture_id).unwrap().as_deref(),
            Some(blk1_id.as_str())
        );
        assert_eq!(router.storage().list_blocks(&lecture_id).unwrap().len(), 1);

        // Immediately after reopen, capture telemetry starts at 12_000 ms
        match router.build_capture_telemetry() {
            TelemetryFrame::Capture(p) => {
                assert_eq!(p.capture_state, CaptureState::Recording);
                assert_eq!(p.lecture_id.as_deref(), Some(lecture_id.as_str()));
                assert_eq!(p.elapsed_ms, 12_000);
            }
            _ => panic!("expected capture telemetry"),
        }

        // Newly started PcmInputPort timestamps start from 0; router adds onto 12_000 ms
        router.pcm_input_mut().frames = vec![
            PcmFrame {
                samples: vec![0.25; 320],
                sample_rate_hz: 16_000,
                channels: 1,
                timestamp_ms: 2_500,
            },
            PcmFrame {
                samples: vec![0.25; 320],
                sample_rate_hz: 16_000,
                channels: 1,
                timestamp_ms: 5_000,
            },
            PcmFrame {
                samples: vec![0.25; 320],
                sample_rate_hz: 16_000,
                channels: 1,
                timestamp_ms: 8_000,
            },
        ];

        match router
            .poll_capture_telemetry(&mut sink)
            .expect("poll s2 f1")
            .expect("frame")
        {
            TelemetryFrame::Capture(p) => assert_eq!(p.elapsed_ms, 14_500),
            _ => panic!("expected capture telemetry"),
        }
        match router
            .poll_capture_telemetry(&mut sink)
            .expect("poll s2 f2")
            .expect("frame")
        {
            TelemetryFrame::Capture(p) => assert_eq!(p.elapsed_ms, 17_000),
            _ => panic!("expected capture telemetry"),
        }

        // New note block created during resumed session stamps continued audio offset (17_000 ms)
        let (blk2_reply, _) = router.handle_intent(IntentRequest::new(
            "op_blk_s2",
            IntentOp::NotebookCreateBlock(CreateBlockPayload {
                lecture_id: lecture_id.clone(),
                after_block_id: Some(Some(blk1_id)),
                block_type: BlockType::Paragraph,
                content_md: "LR(1) shift-reduce tables".to_string(),
                code_lang: None,
                callout_kind: None,
            }),
        ));
        assert!(blk2_reply.is_ok());
        let blk2_id = blk2_reply.data().unwrap()["blockId"]
            .as_str()
            .unwrap()
            .to_string();
        let blk2 = router
            .storage()
            .get_block(&blk2_id)
            .unwrap()
            .expect("blk2 stored");
        assert_eq!(blk2.audio_start_ms, 17_000);
        assert_eq!(blk2.audio_end_ms, 17_000);

        // Live pause + live unpause (Case A) continues advancing cleanly on top of 12_000 base
        let (pause_reply, _) = router.handle_intent(IntentRequest::new(
            "op_pause_2",
            IntentOp::CapturePause(LectureIdPayload {
                lecture_id: lecture_id.clone(),
            }),
        ));
        assert!(pause_reply.is_ok());

        let (unpause_reply, _) = router.handle_intent(IntentRequest::new(
            "op_unpause_2",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: lecture_id.clone(),
            }),
        ));
        assert!(unpause_reply.is_ok());

        match router
            .poll_capture_telemetry(&mut sink)
            .expect("poll s2 f3")
            .expect("frame")
        {
            TelemetryFrame::Capture(p) => assert_eq!(p.elapsed_ms, 20_000),
            _ => panic!("expected capture telemetry"),
        }

        // Stop persists combined 20_000 ms duration and new ended_at
        let (stop2_reply, _) = router.handle_intent(IntentRequest::new(
            "op_stop_2",
            IntentOp::CaptureStop(LectureIdPayload {
                lecture_id: lecture_id.clone(),
            }),
        ));
        assert!(stop2_reply.is_ok());

        let (final_lec, _) = router
            .storage()
            .get_lecture(&lecture_id)
            .unwrap()
            .expect("final lecture");
        assert_eq!(final_lec.status, LectureStatus::Completed);
        assert!(final_lec.ended_at.is_some());
        assert_eq!(final_lec.duration_ms, 20_000);
        assert_eq!(final_lec.course_id, course_id);
    }

    #[test]
    fn capture_resume_reopens_reloaded_paused_lecture_after_restart() {
        let mut router = make_test_router();
        router
            .storage_mut()
            .upsert_course(&Course {
                id: "c_reload".to_string(),
                title: "Distributed Systems".to_string(),
                color_hex: "#2563EB".to_string(),
                glossary_hint: String::new(),
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_000,
            })
            .expect("seed course");
        router
            .storage_mut()
            .upsert_lecture(&Lecture {
                id: "l_paused_crash".to_string(),
                course_id: "c_reload".to_string(),
                title: "Raft Consensus".to_string(),
                started_at: 1_700_000_100_000,
                ended_at: None,
                duration_ms: 18_500,
                audio_path: "recordings/l_paused_crash.ogg".to_string(),
                status: LectureStatus::Paused,
            })
            .expect("seed paused lecture");

        // Router starts in CaptureState::Idle (simulating app restart)
        assert_eq!(
            router.build_capture_projection().capture_state,
            CaptureState::Idle
        );

        let (reply, patches) = router.handle_intent(IntentRequest::new(
            "op_reopen_paused",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: "l_paused_crash".to_string(),
            }),
        ));
        assert!(reply.is_ok());
        assert_eq!(
            reply.data().unwrap()["lectureId"].as_str(),
            Some("l_paused_crash")
        );
        assert_eq!(patches.len(), 3);
        assert_eq!(
            router.build_capture_projection().capture_state,
            CaptureState::Recording
        );

        let (stored, _) = router
            .storage()
            .get_lecture("l_paused_crash")
            .unwrap()
            .expect("lecture");
        assert_eq!(stored.status, LectureStatus::Recording);
        assert_eq!(stored.ended_at, None);

        router.pcm_input_mut().frames = vec![PcmFrame {
            samples: vec![0.25; 320],
            sample_rate_hz: 16_000,
            channels: 1,
            timestamp_ms: 1_500,
        }];
        let mut sink = VecTelemetrySink::new();
        match router
            .poll_capture_telemetry(&mut sink)
            .expect("poll")
            .expect("frame")
        {
            TelemetryFrame::Capture(p) => assert_eq!(p.elapsed_ms, 20_000),
            _ => panic!("expected capture telemetry"),
        }

        let (stop_reply, _) = router.handle_intent(IntentRequest::new(
            "op_stop_reloaded",
            IntentOp::CaptureStop(LectureIdPayload {
                lecture_id: "l_paused_crash".to_string(),
            }),
        ));
        assert!(stop_reply.is_ok());
        let (finished, _) = router
            .storage()
            .get_lecture("l_paused_crash")
            .unwrap()
            .expect("lecture");
        assert_eq!(finished.status, LectureStatus::Completed);
        assert_eq!(finished.duration_ms, 20_000);
        assert!(finished.ended_at.is_some());
    }

    #[test]
    fn capture_resume_handles_not_found_conflict_and_permission_denied_safely() {
        let mut router = make_test_router();
        router.pcm_input_mut().frames = vec![PcmFrame {
            samples: vec![0.25; 320],
            sample_rate_hz: 16_000,
            channels: 1,
            timestamp_ms: 9_000,
        }];

        // 1. Unknown lectureId while Idle -> NotFound
        let (missing_reply, missing_patches) = router.handle_intent(IntentRequest::new(
            "op_missing_resume",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: "l_does_not_exist".to_string(),
            }),
        ));
        assert_eq!(
            missing_reply.error().expect("not found").code,
            HostErrorCode::NotFound
        );
        assert_eq!(
            missing_reply.error().unwrap().user_message,
            MSG_SESSION_NOT_FOUND
        );
        assert!(missing_patches.is_empty());

        // Seed course + lecture A (Completed with 9_000 ms) and start lecture B
        let (c_reply, _) = router.handle_intent(IntentRequest::new(
            "op_c_guard",
            IntentOp::NotebookSaveCourse(SaveCoursePayload {
                id: None,
                title: "Networks".to_string(),
                color_hex: "#2563EB".to_string(),
                glossary_hint: None,
            }),
        ));
        let course_id = c_reply.data().unwrap()["courseId"]
            .as_str()
            .unwrap()
            .to_string();

        let (start_a, _) = router.handle_intent(IntentRequest::new(
            "op_start_a",
            IntentOp::CaptureStart(CaptureStartPayload {
                course_id: course_id.clone(),
                title: Some(Some("Lecture A".to_string())),
                source_id: None,
            }),
        ));
        let lec_a = start_a.data().unwrap()["lectureId"]
            .as_str()
            .unwrap()
            .to_string();
        let mut sink = VecTelemetrySink::new();
        let _ = router.poll_capture_telemetry(&mut sink);
        let (stop_a, _) = router.handle_intent(IntentRequest::new(
            "op_stop_a",
            IntentOp::CaptureStop(LectureIdPayload {
                lecture_id: lec_a.clone(),
            }),
        ));
        assert!(stop_a.is_ok());

        let (lec_a_snapshot, _) = router.storage().get_lecture(&lec_a).unwrap().unwrap();
        assert_eq!(lec_a_snapshot.status, LectureStatus::Completed);
        assert_eq!(lec_a_snapshot.duration_ms, 9_000);
        assert!(lec_a_snapshot.ended_at.is_some());

        // Start lecture B
        let (start_b, _) = router.handle_intent(IntentRequest::new(
            "op_start_b",
            IntentOp::CaptureStart(CaptureStartPayload {
                course_id,
                title: Some(Some("Lecture B".to_string())),
                source_id: None,
            }),
        ));
        let lec_b = start_b.data().unwrap()["lectureId"]
            .as_str()
            .unwrap()
            .to_string();

        // 2. Resuming lecture A while lecture B is Recording -> Conflict
        let (conflict_rec, conflict_rec_patches) = router.handle_intent(IntentRequest::new(
            "op_conflict_rec",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: lec_a.clone(),
            }),
        ));
        assert_eq!(
            conflict_rec.error().expect("conflict").code,
            HostErrorCode::Conflict
        );
        assert!(conflict_rec_patches.is_empty());

        // 3. Resuming lecture A while lecture B is Paused -> Conflict
        let (pause_b, _) = router.handle_intent(IntentRequest::new(
            "op_pause_b",
            IntentOp::CapturePause(LectureIdPayload {
                lecture_id: lec_b.clone(),
            }),
        ));
        assert!(pause_b.is_ok());
        let (conflict_paused, conflict_paused_patches) = router.handle_intent(IntentRequest::new(
            "op_conflict_paused",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: lec_a.clone(),
            }),
        ));
        assert_eq!(
            conflict_paused.error().expect("conflict").code,
            HostErrorCode::Conflict
        );
        assert!(conflict_paused_patches.is_empty());

        // Stop lecture B -> back to Idle
        let (stop_b, _) = router.handle_intent(IntentRequest::new(
            "op_stop_b",
            IntentOp::CaptureStop(LectureIdPayload { lecture_id: lec_b }),
        ));
        assert!(stop_b.is_ok());

        // 4. Resuming lecture A when microphone_granted == false -> PermissionDenied + lecture A untouched!
        router.set_permissions(PermissionStatus {
            microphone_granted: false,
            ..Default::default()
        });
        let (perm_reply, perm_patches) = router.handle_intent(IntentRequest::new(
            "op_perm_denied",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: lec_a.clone(),
            }),
        ));
        assert_eq!(
            perm_reply.error().expect("permission denied").code,
            HostErrorCode::PermissionDenied
        );
        assert_eq!(
            perm_reply.error().unwrap().user_message,
            MSG_ALLOW_MICROPHONE
        );
        assert_eq!(perm_patches.len(), 1);
        assert_eq!(perm_patches[0].domain(), HostDomain::Capture);
        assert_eq!(
            router.build_capture_projection().capture_state,
            CaptureState::Idle
        );
        assert!(!router.pcm_input().started);

        let (lec_a_after_denied, _) = router.storage().get_lecture(&lec_a).unwrap().unwrap();
        assert_eq!(lec_a_after_denied.status, LectureStatus::Completed);
        assert_eq!(lec_a_after_denied.ended_at, lec_a_snapshot.ended_at);
        assert_eq!(lec_a_after_denied.duration_ms, 9_000);

        // 5. OS-level PermissionDenied from pcm_input.start() clears microphone_granted & leaves lecture untouched
        router.set_permissions(PermissionStatus::default());
        router.pcm_input_mut().next_start_error = Some(AudioError::PermissionDenied);
        let (os_denied_reply, os_denied_patches) = router.handle_intent(IntentRequest::new(
            "op_os_perm_denied",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: lec_a.clone(),
            }),
        ));
        assert_eq!(
            os_denied_reply.error().expect("os permission denied").code,
            HostErrorCode::PermissionDenied
        );
        assert_eq!(os_denied_patches.len(), 1);
        assert!(
            !router
                .build_capture_projection()
                .permissions
                .microphone_granted
        );
        let (lec_a_after_os_denied, _) = router.storage().get_lecture(&lec_a).unwrap().unwrap();
        assert_eq!(lec_a_after_os_denied.status, LectureStatus::Completed);
        assert_eq!(lec_a_after_os_denied.ended_at, lec_a_snapshot.ended_at);

        // 6. Unavailable active audio source -> ValidationError & leaves lecture untouched
        router.set_permissions(PermissionStatus::default());
        router.pcm_input_mut().sources.clear();
        let (src_err_reply, src_err_patches) = router.handle_intent(IntentRequest::new(
            "op_src_unavail_resume",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: lec_a.clone(),
            }),
        ));
        assert_eq!(
            src_err_reply.error().expect("source unavailable").code,
            HostErrorCode::ValidationError
        );
        assert_eq!(
            src_err_reply.error().unwrap().user_message,
            MSG_SOURCE_UNAVAILABLE
        );
        assert!(src_err_patches.is_empty());
        let (lec_a_after_src_err, _) = router.storage().get_lecture(&lec_a).unwrap().unwrap();
        assert_eq!(lec_a_after_src_err.status, LectureStatus::Completed);
        assert_eq!(lec_a_after_src_err.ended_at, lec_a_snapshot.ended_at);
    }

    #[test]
    fn capture_resume_clears_silenced_flag_for_active_recording_session() {
        let mut router = make_test_router();
        let (c_reply, _) = router.handle_intent(IntentRequest::new(
            "op_c_silenced",
            IntentOp::NotebookSaveCourse(SaveCoursePayload {
                id: None,
                title: "Acoustics".to_string(),
                color_hex: "#2563EB".to_string(),
                glossary_hint: None,
            }),
        ));
        let course_id = c_reply.data().unwrap()["courseId"]
            .as_str()
            .unwrap()
            .to_string();

        let (start_reply, _) = router.handle_intent(IntentRequest::new(
            "op_start_silenced",
            IntentOp::CaptureStart(CaptureStartPayload {
                course_id,
                title: Some(Some("Waveforms".to_string())),
                source_id: None,
            }),
        ));
        let lecture_id = start_reply.data().unwrap()["lectureId"]
            .as_str()
            .unwrap()
            .to_string();

        // Simulate silenced microphone while actively recording
        router.is_silenced = true;
        assert!(router.build_capture_projection().is_silenced);

        let (resume_reply, resume_patches) = router.handle_intent(IntentRequest::new(
            "op_resume_silenced",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: lecture_id.clone(),
            }),
        ));
        assert!(
            resume_reply.is_ok(),
            "silenced-mic recovery resume should succeed: {resume_reply:?}"
        );
        assert_eq!(resume_patches.len(), 1);
        match &resume_patches[0].body {
            StatePatchBody::CaptureReset(proj) => {
                assert_eq!(proj.capture_state, CaptureState::Recording);
                assert_eq!(proj.lecture_id.as_deref(), Some(lecture_id.as_str()));
                assert!(!proj.is_silenced);
            }
            other => panic!("expected CaptureReset, got {other:?}"),
        }
        assert!(!router.build_capture_projection().is_silenced);

        // Once unsilenced, resuming a different lecture while recording still returns Conflict
        let (conflict_reply, conflict_patches) = router.handle_intent(IntentRequest::new(
            "op_resume_other_while_rec",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: "l_other".to_string(),
            }),
        ));
        assert_eq!(
            conflict_reply.error().expect("conflict").code,
            HostErrorCode::Conflict
        );
        assert!(conflict_patches.is_empty());
    }

    #[test]
    fn startup_converts_stale_recording_row_to_paused_and_idle_stop_finalizes_it() {
        let mut storage = StorageSyncEngine::open_in_memory().expect("storage");
        storage
            .upsert_course(&Course {
                id: "c_crash".to_string(),
                title: "Systems".to_string(),
                color_hex: "#2563EB".to_string(),
                glossary_hint: String::new(),
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_000,
            })
            .expect("seed course");
        storage
            .upsert_lecture(&Lecture {
                id: "l_stale_rec".to_string(),
                course_id: "c_crash".to_string(),
                title: "Interrupted Session".to_string(),
                started_at: 1_700_000_100_000,
                ended_at: None,
                duration_ms: 6_200,
                audio_path: "recordings/l_stale_rec.ogg".to_string(),
                status: LectureStatus::Recording,
            })
            .expect("seed stale recording");
        storage
            .upsert_lecture(&Lecture {
                id: "l_already_done".to_string(),
                course_id: "c_crash".to_string(),
                title: "Finished Session".to_string(),
                started_at: 1_700_000_050_000,
                ended_at: Some(1_700_000_090_000),
                duration_ms: 40_000,
                audio_path: "recordings/l_already_done.ogg".to_string(),
                status: LectureStatus::Completed,
            })
            .expect("seed completed");

        let mut router = HostLinkRouter::new(
            storage,
            CredentialVault::new(InMemorySecretStore::new()),
            NullPcmInputPort::default(),
        )
        .with_clock(|| 1_700_000_500_000);

        // Startup converts stale RECORDING row -> PAUSED
        let (recovered, _) = router
            .storage()
            .get_lecture("l_stale_rec")
            .unwrap()
            .expect("stale lecture exists");
        assert_eq!(recovered.status, LectureStatus::Paused);
        assert_eq!(recovered.ended_at, None);
        assert_eq!(recovered.duration_ms, 6_200);

        // Idle capture.stop finalizes interrupted PAUSED lecture cleanly
        let (stop_reply, stop_patches) = router.handle_intent(IntentRequest::new(
            "op_idle_stop",
            IntentOp::CaptureStop(LectureIdPayload {
                lecture_id: "l_stale_rec".to_string(),
            }),
        ));
        assert!(stop_reply.is_ok(), "idle stop failed: {stop_reply:?}");
        assert_eq!(stop_patches.len(), 3);
        assert_eq!(stop_patches[0].domain(), HostDomain::Capture);
        assert_eq!(stop_patches[1].domain(), HostDomain::Notebook);
        assert_eq!(stop_patches[2].domain(), HostDomain::Playback);

        let (finalized, _) = router
            .storage()
            .get_lecture("l_stale_rec")
            .unwrap()
            .expect("finalized lecture");
        assert_eq!(finalized.status, LectureStatus::Completed);
        assert_eq!(finalized.ended_at, Some(1_700_000_500_000));
        assert_eq!(finalized.duration_ms, 6_200);

        // Idle capture.stop on Completed or NotFound preserves Conflict
        for target in ["l_already_done", "l_missing"] {
            let (err_reply, err_patches) = router.handle_intent(IntentRequest::new(
                format!("op_conflict_{target}"),
                IntentOp::CaptureStop(LectureIdPayload {
                    lecture_id: target.to_string(),
                }),
            ));
            assert_eq!(
                err_reply.error().expect("expected conflict").code,
                HostErrorCode::Conflict
            );
            assert!(err_patches.is_empty());
        }
    }

    #[test]
    fn capture_resume_backfills_blank_audio_path_is_idempotent_and_syncs_elapsed_floor() {
        let mut router = make_test_router();
        router
            .storage_mut()
            .upsert_course(&Course {
                id: "c_blank".to_string(),
                title: "Notes".to_string(),
                color_hex: "#2563EB".to_string(),
                glossary_hint: String::new(),
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_000,
            })
            .expect("seed course");
        router
            .storage_mut()
            .upsert_lecture(&Lecture {
                id: "l_blank_note".to_string(),
                course_id: "c_blank".to_string(),
                title: "Blank Note".to_string(),
                started_at: 1_700_000_010_000,
                ended_at: Some(1_700_000_020_000),
                duration_ms: 0,
                audio_path: String::new(),
                status: LectureStatus::Completed,
            })
            .expect("seed blank lecture");

        // Reopening blank note backfills audio_path
        let (reopen_reply, _) = router.handle_intent(IntentRequest::new(
            "op_reopen_blank",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: "l_blank_note".to_string(),
            }),
        ));
        assert!(reopen_reply.is_ok());
        assert_eq!(
            reopen_reply.data().unwrap()["lectureId"].as_str(),
            Some("l_blank_note")
        );
        let (reopened, _) = router
            .storage()
            .get_lecture("l_blank_note")
            .unwrap()
            .unwrap();
        assert_eq!(reopened.audio_path, "recordings/l_blank_note.ogg");
        assert_eq!(reopened.status, LectureStatus::Recording);

        // Idempotent active capture.resume works both when NOT silenced and when silenced
        let (idem_reply, idem_patches) = router.handle_intent(IntentRequest::new(
            "op_idem_resume",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: "l_blank_note".to_string(),
            }),
        ));
        assert!(
            idem_reply.is_ok(),
            "idempotent resume failed: {idem_reply:?}"
        );
        assert_eq!(
            idem_reply.data().unwrap()["lectureId"].as_str(),
            Some("l_blank_note")
        );
        assert_eq!(idem_patches.len(), 1);
        assert_eq!(idem_patches[0].domain(), HostDomain::Capture);

        // Live pause + unpause (Case A) returns lectureId
        let (pause_reply, _) = router.handle_intent(IntentRequest::new(
            "op_pause_blank",
            IntentOp::CapturePause(LectureIdPayload {
                lecture_id: "l_blank_note".to_string(),
            }),
        ));
        assert!(pause_reply.is_ok());
        let (unpause_reply, _) = router.handle_intent(IntentRequest::new(
            "op_unpause_blank",
            IntentOp::CaptureResume(LectureIdPayload {
                lecture_id: "l_blank_note".to_string(),
            }),
        ));
        assert!(unpause_reply.is_ok());
        assert_eq!(
            unpause_reply.data().unwrap()["lectureId"].as_str(),
            Some("l_blank_note")
        );

        // sync_capture_elapsed_floor raises floor + persists duration_ms, ignores lower/other IDs
        assert!(router.sync_capture_elapsed_floor("l_blank_note", 15_000));
        assert!(!router.sync_capture_elapsed_floor("l_blank_note", 8_000));
        assert!(!router.sync_capture_elapsed_floor("l_other", 99_000));

        // build_capture_and_notebook_reset_patches yields CaptureReset + NotebookReset with updated duration
        let refresh = router.build_capture_and_notebook_reset_patches();
        assert_eq!(refresh.len(), 2);
        assert!(matches!(refresh[0].body, StatePatchBody::CaptureReset(_)));
        assert!(matches!(refresh[1].body, StatePatchBody::NotebookReset(_)));

        match router.build_capture_telemetry() {
            TelemetryFrame::Capture(p) => assert_eq!(p.elapsed_ms, 15_000),
            _ => panic!("expected capture telemetry"),
        }
        let (synced, _) = router
            .storage()
            .get_lecture("l_blank_note")
            .unwrap()
            .unwrap();
        assert_eq!(synced.duration_ms, 15_000);

        router.pcm_input_mut().frames = vec![PcmFrame {
            samples: vec![0.25; 320],
            sample_rate_hz: 16_000,
            channels: 1,
            timestamp_ms: 2_000,
        }];
        let mut sink = VecTelemetrySink::new();
        match router
            .poll_capture_telemetry(&mut sink)
            .expect("poll")
            .expect("frame")
        {
            TelemetryFrame::Capture(p) => assert_eq!(p.elapsed_ms, 17_000),
            _ => panic!("expected capture telemetry"),
        }

        // Active stop persists 17_000 ms and resets both capture_elapsed_ms and base to 0
        let (stop_reply, _) = router.handle_intent(IntentRequest::new(
            "op_stop_blank",
            IntentOp::CaptureStop(LectureIdPayload {
                lecture_id: "l_blank_note".to_string(),
            }),
        ));
        assert!(stop_reply.is_ok());
        let (finished, _) = router
            .storage()
            .get_lecture("l_blank_note")
            .unwrap()
            .unwrap();
        assert_eq!(finished.duration_ms, 17_000);
        match router.build_capture_telemetry() {
            TelemetryFrame::Capture(p) => assert_eq!(p.elapsed_ms, 0),
            _ => panic!("expected capture telemetry"),
        }

        // sync_idle_lecture_duration_floor updates idle PAUSED lecture before CaptureStop,
        // and ignores COMPLETED lectures or non-increasing durations.
        assert!(!router.sync_idle_lecture_duration_floor("l_blank_note", 25_000));
        router
            .storage_mut()
            .update_lecture_status("l_blank_note", LectureStatus::Paused, None, 4_000)
            .expect("mark paused");
        assert!(!router.sync_idle_lecture_duration_floor("l_blank_note", 3_000));
        assert!(router.sync_idle_lecture_duration_floor("l_blank_note", 9_500));
        let (idle_stop_reply, _) = router.handle_intent(IntentRequest::new(
            "op_stop_idle_synced",
            IntentOp::CaptureStop(LectureIdPayload {
                lecture_id: "l_blank_note".to_string(),
            }),
        ));
        assert!(idle_stop_reply.is_ok());
        let (final_idle, _) = router
            .storage()
            .get_lecture("l_blank_note")
            .unwrap()
            .unwrap();
        assert_eq!(final_idle.status, LectureStatus::Completed);
        assert_eq!(final_idle.duration_ms, 9_500);
    }
}
