//! Main-window-scoped `HostLink` v2 IPC dispatcher for Keyleaf Desktop.
//!
//! Security invariant (carried forward from `#119`):
//! - Inbound `host_intent` commands are accepted ONLY from `MAIN_WINDOW_LABEL` (`"main"`).
//!   Any non-`"main"` caller label is rejected with `PERMISSION_DENIED` before touching the router.
//! - Outbound `StatePatch` and `TelemetryFrame` payloads are emitted ONLY to `MAIN_WINDOW_LABEL`
//!   (corresponding to Tauri v2 `app.emit_to("main", ...)` or a main-window `ipc::Channel`),
//!   NEVER broadcast globally via `app.emit(...)`.

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use desktop_core::host_link::LectureIdPayload;
use desktop_core::router::{
    MSG_ALLOW_MICROPHONE, MSG_INVALID_REQUEST, MSG_SESSION_NOT_FOUND, MSG_UNSUPPORTED_ASSISTANT,
    MSG_VAULT_CORRUPTED,
};
use desktop_core::{
    AudioError, CaptureDeltaPatch, EndpointConfig, EndpointProbe, HostDomain, HostErrorCode,
    HostLinkRouter, HostToWebFrame, IntentOp, IntentReply, IntentRequest, NotebookDeltaPatch,
    PcmInputPort, QaRole, QaTurn, ResolvedSecrets, RunAssistantPayload, SecretStore, StatePatch,
    StatePatchBody, TelemetryFrame, VaultError, VecTelemetrySink, encode_host_to_web_frame,
    parse_and_validate_intent,
};
use serde_json::{Value, json};
use thiserror::Error;

use crate::ai_client::{AiClientError, DesktopAiClient};
use crate::macos_tap::{MSG_MACOS_AUDIO_CAPTURE_DENIED, SOURCE_ID_MACOS_PROCESS_TAP};
use crate::tray::TrayMenuModel;
use crate::windows_wasapi::{
    APP_LOOPBACK_PREFIX, MSG_WINDOWS_AUDIO_DENIED, MSG_WINDOWS_AUDIO_UNAVAILABLE,
    MSG_WINDOWS_DEVICE_REMOVED, SOURCE_ID_SYSTEM_LOOPBACK,
};

/// Maximum UTF-8 bytes of lecture note context forwarded to an assistant call (`64 KiB`).
const MAX_ASSISTANT_CONTEXT_BYTES: usize = 64 * 1024;
/// Maximum cached Q&A turns retained in memory per lecture.
const MAX_QA_TURNS_PER_LECTURE: usize = 100;
/// Maximum lectures retained in the in-memory Q&A cache.
const MAX_CACHED_QA_LECTURES: usize = 64;
/// Maximum UTF-8 bytes stored per cached Q&A turn to keep memory strictly bounded (`64 KiB`).
const MAX_QA_TURN_CONTENT_BYTES: usize = 64 * 1024;

/// Optional host-supplied callback answering `notebook.runAssistant` (`action: "ask"`).
pub type AssistantAskCallback = Box<
    dyn FnMut(&str, &EndpointConfig, &ResolvedSecrets, &str) -> Result<String, AiClientError>
        + Send,
>;

/// Canonical Tauri window label permitted to invoke `host_intent` and receive `HostToWebFrame`s.
pub const MAIN_WINDOW_LABEL: &str = "main";
/// Command name invoked by `web-canvas/src/bridge-client/tauriHostLink.ts`.
pub const TAURI_HOST_INTENT_COMMAND: &str = "host_intent";
/// Targeted event name listened on by `web-canvas/src/bridge-client/tauriHostLink.ts`.
pub const TAURI_HOST_FRAME_EVENT: &str = "keyleaf://host-frame";
/// Upper bound on inbound JSON frame size (1 MiB) to prevent memory-exhaustion DoS.
pub const MAX_INBOUND_FRAME_BYTES: usize = 1024 * 1024;

pub const MSG_WINDOW_ACCESS_DENIED: &str =
    "This action is only available in the main Keyleaf window.";
pub const MSG_DELIVERY_FAILED: &str = "Could not deliver the latest update to the app view.";
pub const MSG_AUDIO_CAPTURE_FAILED: &str =
    "Could not capture audio from the selected source. Please try again.";

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum EmitterError {
    #[error("refused to emit event to untrusted window '{0}'")]
    UntrustedTargetWindow(String),
    #[error("event channel unavailable: {0}")]
    TransportUnavailable(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ShellCaptureError {
    #[error("{0}")]
    PermissionDenied(&'static str),
    #[error("{0}")]
    Audio(&'static str),
    #[error("telemetry delivery failed: {0}")]
    Delivery(#[from] EmitterError),
}

/// Outbound frame sink targeting a single named window (`emit_to("main", ...)` or `ipc::Channel`).
pub trait MainWindowEmitter: Send {
    fn emit_to_window(
        &mut self,
        target_window: &str,
        event_name: &str,
        frame_json: &str,
    ) -> Result<(), EmitterError>;
}

/// Recorded outbound frame captured by [`RecordingMainWindowEmitter`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmittedFrame {
    pub target_window: String,
    pub event_name: String,
    pub frame_json: String,
}

/// Deterministic in-memory [`MainWindowEmitter`] enforcing strict `"main"` window targeting.
#[derive(Debug, Default, Clone)]
pub struct RecordingMainWindowEmitter {
    frames: Vec<EmittedFrame>,
    fail_delivery: bool,
}

impl RecordingMainWindowEmitter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_fail_delivery(&mut self, fail: bool) {
        self.fail_delivery = fail;
    }

    pub fn frames(&self) -> &[EmittedFrame] {
        &self.frames
    }

    pub fn drain(&mut self) -> Vec<EmittedFrame> {
        std::mem::take(&mut self.frames)
    }
}

impl MainWindowEmitter for RecordingMainWindowEmitter {
    fn emit_to_window(
        &mut self,
        target_window: &str,
        event_name: &str,
        frame_json: &str,
    ) -> Result<(), EmitterError> {
        if target_window != MAIN_WINDOW_LABEL {
            return Err(EmitterError::UntrustedTargetWindow(
                target_window.to_string(),
            ));
        }
        if self.fail_delivery {
            return Err(EmitterError::TransportUnavailable(
                "simulated main window channel closed".to_string(),
            ));
        }
        self.frames.push(EmittedFrame {
            target_window: target_window.to_string(),
            event_name: event_name.to_string(),
            frame_json: frame_json.to_string(),
        });
        Ok(())
    }
}

/// Shared desktop host runtime wiring `desktop_core::HostLinkRouter` to a main-window-only emitter.
pub struct DesktopAppRuntime<S: SecretStore, P: PcmInputPort, E: MainWindowEmitter> {
    router: HostLinkRouter<S, P>,
    emitter: E,
    internal_intent_seq: u64,
    ai_client: Option<DesktopAiClient>,
    assistant_callback: Option<AssistantAskCallback>,
    qa_turns_by_lecture: HashMap<String, Vec<QaTurn>>,
}

impl<S: SecretStore, P: PcmInputPort, E: MainWindowEmitter> DesktopAppRuntime<S, P, E> {
    pub fn new(router: HostLinkRouter<S, P>, emitter: E) -> Self {
        Self {
            router,
            emitter,
            internal_intent_seq: 0,
            ai_client: None,
            assistant_callback: None,
            qa_turns_by_lecture: HashMap::new(),
        }
    }

    /// Attaches a [`DesktopAiClient`] for both `vault.testEndpoint` health probes and
    /// `notebook.runAssistant` (`ask` / `clearQa`) workflows.
    pub fn with_ai_client(mut self, client: DesktopAiClient) -> Self {
        self.router.set_endpoint_probe(Box::new(client.clone()));
        self.ai_client = Some(client);
        self
    }

    /// Attaches an optional custom endpoint health probe to the underlying router.
    pub fn with_endpoint_probe(mut self, probe: Box<dyn EndpointProbe>) -> Self {
        self.router.set_endpoint_probe(probe);
        self
    }

    /// Attaches an optional host callback handling `notebook.runAssistant` (`ask`) requests.
    pub fn with_assistant_callback(mut self, callback: AssistantAskCallback) -> Self {
        self.assistant_callback = Some(callback);
        self
    }

    pub fn ai_client(&self) -> Option<&DesktopAiClient> {
        self.ai_client.as_ref()
    }

    pub fn router(&self) -> &HostLinkRouter<S, P> {
        &self.router
    }

    pub fn router_mut(&mut self) -> &mut HostLinkRouter<S, P> {
        &mut self.router
    }

    pub fn emitter(&self) -> &E {
        &self.emitter
    }

    pub fn emitter_mut(&mut self) -> &mut E {
        &mut self.emitter
    }

    /// Derives the current tray menu model from the router's live `CaptureState`.
    pub fn tray_menu(&self) -> TrayMenuModel {
        let capture = self.router.build_capture_projection();
        TrayMenuModel::from_capture_state(capture.capture_state)
    }

    /// Handles an inbound `host_intent` frame from a webview window.
    ///
    /// - Rejects any `caller_window != "main"` with `PERMISSION_DENIED` without mutating state.
    /// - Rejects oversized or malformed frames with `VALIDATION_ERROR` without leaking raw input.
    /// - Emits resulting `StatePatch`es exclusively to `"main"` on `keyleaf://host-frame`.
    pub fn handle_host_intent(&mut self, caller_window: &str, raw_frame_json: &str) -> String {
        if caller_window != MAIN_WINDOW_LABEL {
            let intent_id = extract_best_effort_intent_id(raw_frame_json);
            return serialize_reply(&IntentReply::err(
                intent_id,
                HostErrorCode::PermissionDenied,
                MSG_WINDOW_ACCESS_DENIED,
            ));
        }

        if raw_frame_json.len() > MAX_INBOUND_FRAME_BYTES {
            return serialize_reply(&IntentReply::err(
                "unknown",
                HostErrorCode::ValidationError,
                MSG_INVALID_REQUEST,
            ));
        }

        let parsed = match parse_and_validate_intent(raw_frame_json) {
            Ok(req) => req,
            Err(_) => {
                let intent_id = extract_best_effort_intent_id(raw_frame_json);
                return serialize_reply(&IntentReply::err(
                    intent_id,
                    HostErrorCode::ValidationError,
                    MSG_INVALID_REQUEST,
                ));
            }
        };

        let (reply, patches) = match parsed.op {
            IntentOp::NotebookRunAssistant(payload)
                if self.assistant_callback.is_some() || self.ai_client.is_some() =>
            {
                self.handle_run_assistant(parsed.intent_id, payload)
            }
            IntentOp::NotebookDeleteLecture(ref payload) => {
                let deleted_id = payload.lecture_id.clone();
                let res = self.router.handle_intent(parsed);
                if res.0.is_ok() {
                    self.qa_turns_by_lecture.remove(&deleted_id);
                }
                res
            }
            IntentOp::NotebookDeleteCourse(_) => {
                let res = self.router.handle_intent(parsed);
                if res.0.is_ok() {
                    self.prune_deleted_lecture_qa();
                }
                res
            }
            _ => self.router.handle_intent(parsed),
        };

        let mut delivery_err = false;
        for patch in patches {
            if self.emit_host_frame(&HostToWebFrame::from(patch)).is_err() {
                delivery_err = true;
            }
        }
        if delivery_err && reply.is_ok() {
            return serialize_reply(&IntentReply::err(
                reply.intent_id,
                HostErrorCode::InternalError,
                MSG_DELIVERY_FAILED,
            ));
        }
        serialize_reply(&reply)
    }

    fn handle_run_assistant(
        &mut self,
        intent_id: String,
        payload: RunAssistantPayload,
    ) -> (IntentReply, Vec<StatePatch>) {
        match payload {
            RunAssistantPayload::ClearQa { lecture_id } => {
                match self.router.storage().get_lecture(&lecture_id) {
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        return (
                            IntentReply::err(
                                intent_id,
                                HostErrorCode::NotFound,
                                MSG_SESSION_NOT_FOUND,
                            ),
                            Vec::new(),
                        );
                    }
                    Err(_) => {
                        return (
                            IntentReply::err(
                                intent_id,
                                HostErrorCode::InternalError,
                                MSG_DELIVERY_FAILED,
                            ),
                            Vec::new(),
                        );
                    }
                }
                self.qa_turns_by_lecture.remove(&lecture_id);
                let delta = StatePatch::new(
                    self.router.current_generation(HostDomain::Notebook),
                    None,
                    StatePatchBody::NotebookDelta(NotebookDeltaPatch {
                        lecture_id: Some(lecture_id),
                        qa_turns: Some(Vec::new()),
                        ..Default::default()
                    }),
                );
                (IntentReply::ok(intent_id, None), vec![delta])
            }
            RunAssistantPayload::Ask {
                lecture_id,
                question,
            } => {
                let Ok(Some(_)) = self.router.storage().get_lecture(&lecture_id) else {
                    return (
                        IntentReply::err(intent_id, HostErrorCode::NotFound, MSG_SESSION_NOT_FOUND),
                        Vec::new(),
                    );
                };
                let (_, endpoint) = self
                    .router
                    .storage()
                    .get_theme_and_endpoint()
                    .unwrap_or_default();
                let secrets = match self.router.vault().resolve_secrets(None) {
                    Ok(s) => s,
                    Err(VaultError::Corrupted | VaultError::Unavailable(_)) => {
                        let patch = self.router.build_corrupted_vault_reset_patch();
                        return (
                            IntentReply::err(
                                intent_id,
                                HostErrorCode::VaultCorrupted,
                                MSG_VAULT_CORRUPTED,
                            ),
                            vec![patch],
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

                let raw_context = self
                    .router
                    .storage()
                    .export_lecture_markdown(&lecture_id)
                    .map(|(_, content)| content)
                    .unwrap_or_default();
                let context = truncate_utf8_bytes(&raw_context, MAX_ASSISTANT_CONTEXT_BYTES);

                let outcome = if let Some(callback) = self.assistant_callback.as_mut() {
                    callback(&question, &endpoint, &secrets, context)
                } else if let Some(client) = self.ai_client.as_ref() {
                    client.run_assistant(&endpoint, &secrets, &question, context)
                } else {
                    return (
                        IntentReply::err(
                            intent_id,
                            HostErrorCode::UnsupportedCapability,
                            MSG_UNSUPPORTED_ASSISTANT,
                        ),
                        Vec::new(),
                    );
                };

                match outcome {
                    Ok(answer) => {
                        let now_ms = current_unix_ms();
                        self.internal_intent_seq = self.internal_intent_seq.saturating_add(1);
                        let user_turn_id = format!("qa_u_{}", self.internal_intent_seq);
                        self.internal_intent_seq = self.internal_intent_seq.saturating_add(1);
                        let assistant_turn_id = format!("qa_a_{}", self.internal_intent_seq);

                        if !self.qa_turns_by_lecture.contains_key(&lecture_id)
                            && self.qa_turns_by_lecture.len() >= MAX_CACHED_QA_LECTURES
                            && let Some(evict_key) = self.qa_turns_by_lecture.keys().next().cloned()
                        {
                            self.qa_turns_by_lecture.remove(&evict_key);
                        }

                        let turns = self
                            .qa_turns_by_lecture
                            .entry(lecture_id.clone())
                            .or_default();
                        let bounded_question =
                            truncate_utf8_bytes(&question, MAX_QA_TURN_CONTENT_BYTES).to_string();
                        let bounded_answer =
                            truncate_utf8_bytes(&answer, MAX_QA_TURN_CONTENT_BYTES).to_string();
                        turns.push(QaTurn {
                            id: user_turn_id,
                            lecture_id: lecture_id.clone(),
                            role: QaRole::User,
                            content_md: bounded_question,
                            created_at: now_ms,
                            citations: None,
                            applied_edit: None,
                        });
                        turns.push(QaTurn {
                            id: assistant_turn_id,
                            lecture_id: lecture_id.clone(),
                            role: QaRole::Assistant,
                            content_md: bounded_answer,
                            created_at: now_ms,
                            citations: None,
                            applied_edit: None,
                        });
                        if turns.len() > MAX_QA_TURNS_PER_LECTURE {
                            let excess = turns.len() - MAX_QA_TURNS_PER_LECTURE;
                            turns.drain(0..excess);
                        }
                        let snapshot = turns.clone();
                        let delta = StatePatch::new(
                            self.router.current_generation(HostDomain::Notebook),
                            None,
                            StatePatchBody::NotebookDelta(NotebookDeltaPatch {
                                lecture_id: Some(lecture_id),
                                qa_turns: Some(snapshot.clone()),
                                ..Default::default()
                            }),
                        );
                        (
                            IntentReply::ok(
                                intent_id,
                                Some(json!({ "qaTurns": snapshot, "answer": answer })),
                            ),
                            vec![delta],
                        )
                    }
                    Err(err) => (
                        IntentReply::err(intent_id, err.host_error_code(), err.user_message()),
                        Vec::new(),
                    ),
                }
            }
            RunAssistantPayload::UndoQa { .. }
            | RunAssistantPayload::Polish { .. }
            | RunAssistantPayload::Rebuild { .. } => (
                IntentReply::err(
                    intent_id,
                    HostErrorCode::UnsupportedCapability,
                    MSG_UNSUPPORTED_ASSISTANT,
                ),
                Vec::new(),
            ),
        }
    }

    fn prune_deleted_lecture_qa(&mut self) {
        let storage = self.router.storage();
        self.qa_turns_by_lecture
            .retain(|lid, _| matches!(storage.get_lecture(lid), Ok(Some(_))));
    }

    /// Emits a validated `TelemetryFrame` strictly to the `"main"` window.
    pub fn emit_telemetry(&mut self, frame: TelemetryFrame) -> Result<(), EmitterError> {
        self.emit_host_frame(&HostToWebFrame::from(frame))
    }

    /// Emits fresh `CaptureReset`, `NotebookReset`, and capture telemetry frames strictly
    /// to `"main"` after syncing a crash-recovered local audio duration floor.
    pub fn emit_capture_and_notebook_resets(&mut self) -> Result<(), EmitterError> {
        let patches = self.router.build_capture_and_notebook_reset_patches();
        for patch in patches {
            self.emit_host_frame(&HostToWebFrame::from(patch))?;
        }
        let telemetry = self.router.build_capture_telemetry();
        self.emit_host_frame(&HostToWebFrame::from(telemetry))
    }

    /// Polls one capture frame from `HostLinkRouter`, emitting any `TelemetryFrame` strictly to `"main"`.
    ///
    /// When the underlying capture adapter signals `AudioError::PermissionDenied` (such as macOS
    /// silent-frame TCC denial), this stops the active input port and pushes a `CaptureDelta`
    /// updating permission state to `"main"` without desynchronizing router generations.
    pub fn poll_and_emit_capture_telemetry(
        &mut self,
    ) -> Result<Option<TelemetryFrame>, ShellCaptureError> {
        let mut sink = VecTelemetrySink::new();
        match self.router.poll_capture_telemetry(&mut sink) {
            Ok(maybe_frame) => {
                for frame in sink.drain() {
                    self.emit_host_frame(&HostToWebFrame::from(frame))?;
                }
                Ok(maybe_frame)
            }
            Err(AudioError::PermissionDenied) => {
                let projection = self.router.build_capture_projection();
                let denial_message = if projection.active_source_id == SOURCE_ID_MACOS_PROCESS_TAP {
                    MSG_MACOS_AUDIO_CAPTURE_DENIED
                } else if projection.active_source_id == SOURCE_ID_SYSTEM_LOOPBACK
                    || projection.active_source_id.starts_with(APP_LOOPBACK_PREFIX)
                {
                    MSG_WINDOWS_AUDIO_DENIED
                } else {
                    MSG_ALLOW_MICROPHONE
                };

                if let Some(lecture_id) = projection.lecture_id {
                    self.internal_intent_seq = self.internal_intent_seq.saturating_add(1);
                    let stop_id = format!("host_permission_stop_{}", self.internal_intent_seq);
                    let (_, patches) = self.router.handle_intent(IntentRequest::new(
                        stop_id,
                        IntentOp::CaptureStop(LectureIdPayload { lecture_id }),
                    ));
                    for patch in patches {
                        let _ = self.emit_host_frame(&HostToWebFrame::from(patch));
                    }
                } else {
                    let _ = self.router.pcm_input_mut().stop();
                    let delta = StatePatch::new(
                        self.router.current_generation(HostDomain::Capture),
                        None,
                        StatePatchBody::CaptureDelta(CaptureDeltaPatch {
                            permissions: Some(projection.permissions),
                            ..Default::default()
                        }),
                    );
                    let _ = self.emit_host_frame(&HostToWebFrame::from(delta));
                }
                Err(ShellCaptureError::PermissionDenied(denial_message))
            }
            Err(AudioError::Io(io_err)) => {
                let is_fatal_disconnect = matches!(
                    io_err.kind(),
                    std::io::ErrorKind::BrokenPipe
                        | std::io::ErrorKind::NotConnected
                        | std::io::ErrorKind::NotFound
                        | std::io::ErrorKind::PermissionDenied
                        | std::io::ErrorKind::Unsupported
                        | std::io::ErrorKind::Other
                );
                if is_fatal_disconnect {
                    if let Some(lecture_id) = self.router.build_capture_projection().lecture_id {
                        self.internal_intent_seq = self.internal_intent_seq.saturating_add(1);
                        let stop_id = format!("host_device_stop_{}", self.internal_intent_seq);
                        let (_, patches) = self.router.handle_intent(IntentRequest::new(
                            stop_id,
                            IntentOp::CaptureStop(LectureIdPayload { lecture_id }),
                        ));
                        for patch in patches {
                            let _ = self.emit_host_frame(&HostToWebFrame::from(patch));
                        }
                    } else {
                        let _ = self.router.pcm_input_mut().stop();
                    }
                }
                let msg = match io_err.kind() {
                    std::io::ErrorKind::BrokenPipe => MSG_WINDOWS_DEVICE_REMOVED,
                    std::io::ErrorKind::NotConnected | std::io::ErrorKind::NotFound => {
                        MSG_WINDOWS_AUDIO_UNAVAILABLE
                    }
                    _ => MSG_AUDIO_CAPTURE_FAILED,
                };
                Err(ShellCaptureError::Audio(msg))
            }
            Err(_) => Err(ShellCaptureError::Audio(MSG_AUDIO_CAPTURE_FAILED)),
        }
    }

    fn emit_host_frame(&mut self, frame: &HostToWebFrame) -> Result<(), EmitterError> {
        let json = encode_host_to_web_frame(frame)
            .map_err(|err| EmitterError::TransportUnavailable(err.to_string()))?;
        self.emitter
            .emit_to_window(MAIN_WINDOW_LABEL, TAURI_HOST_FRAME_EVENT, &json)
    }
}

/// Top-level command entry point matching the Tauri `host_intent` command contract.
pub fn handle_host_intent<S: SecretStore, P: PcmInputPort, E: MainWindowEmitter>(
    runtime: &mut DesktopAppRuntime<S, P, E>,
    caller_window: &str,
    raw_frame_json: &str,
) -> String {
    runtime.handle_host_intent(caller_window, raw_frame_json)
}

fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> &str {
    if input.len() <= max_bytes {
        return input;
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    &input[..end]
}

fn current_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

fn extract_best_effort_intent_id(raw_frame_json: &str) -> String {
    if raw_frame_json.len() > MAX_INBOUND_FRAME_BYTES {
        return "unknown".to_string();
    }
    serde_json::from_str::<Value>(raw_frame_json)
        .ok()
        .and_then(|val| {
            val.as_object()
                .and_then(|obj| obj.get("intentId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| "unknown".to_string())
}

fn serialize_reply(reply: &IntentReply) -> String {
    encode_host_to_web_frame(&HostToWebFrame::from(reply.clone())).unwrap_or_else(|_| {
        r#"{"frame":"intent_res","intentId":"unknown","ok":false,"error":{"code":"INTERNAL_ERROR","userMessage":"That request is not valid."}}"#
            .to_string()
    })
}

#[cfg(test)]
mod tests {
    use desktop_core::{
        CredentialVault, HostLinkFrame, InMemorySecretStore, NullPcmInputPort, StorageSyncEngine,
        parse_and_validate_frame,
    };

    use super::*;

    fn make_runtime()
    -> DesktopAppRuntime<InMemorySecretStore, NullPcmInputPort, RecordingMainWindowEmitter> {
        let router = HostLinkRouter::new(
            StorageSyncEngine::open_in_memory().expect("in-memory storage"),
            CredentialVault::new(InMemorySecretStore::new()),
            NullPcmInputPort::default(),
        );
        DesktopAppRuntime::new(router, RecordingMainWindowEmitter::new())
    }

    #[test]
    fn rejects_non_main_caller_window_with_permission_denied_and_emits_nothing() {
        let mut runtime = make_runtime();
        let req = r#"{"frame":"intent_req","intentId":"op_evil_1","domain":"notebook","op":"notebook.ready","payload":{}}"#;

        for untrusted in ["popup", "settings", " main", "main ", "", "main\0"] {
            let reply_json = handle_host_intent(&mut runtime, untrusted, req);
            let parsed = parse_and_validate_frame(&reply_json).expect("valid intent_res");
            match parsed {
                HostLinkFrame::IntentRes(reply) => {
                    assert_eq!(reply.intent_id, "op_evil_1");
                    let err = reply.error().expect("expected error reply");
                    assert_eq!(err.code, HostErrorCode::PermissionDenied);
                    assert_eq!(err.user_message, MSG_WINDOW_ACCESS_DENIED);
                }
                other => panic!("expected IntentRes, got {other:?}"),
            }
            assert!(
                runtime.emitter().frames().is_empty(),
                "untrusted caller '{untrusted}' must not emit any StatePatch"
            );
        }
    }

    #[test]
    fn accepts_main_window_and_emits_patches_strictly_to_main() {
        let mut runtime = make_runtime();
        let req = r#"{"frame":"intent_req","intentId":"op_ready_main","domain":"notebook","op":"notebook.ready","payload":{}}"#;

        let reply_json = runtime.handle_host_intent(MAIN_WINDOW_LABEL, req);
        let parsed = parse_and_validate_frame(&reply_json).expect("valid intent_res");
        match parsed {
            HostLinkFrame::IntentRes(reply) => {
                assert!(reply.is_ok());
                assert_eq!(reply.intent_id, "op_ready_main");
            }
            other => panic!("expected IntentRes, got {other:?}"),
        }

        let emitted = runtime.emitter().frames();
        assert_eq!(emitted.len(), 4, "notebook.ready must emit 4 domain resets");
        for item in emitted {
            assert_eq!(item.target_window, MAIN_WINDOW_LABEL);
            assert_eq!(item.event_name, TAURI_HOST_FRAME_EVENT);
            assert!(matches!(
                parse_and_validate_frame(&item.frame_json).expect("valid patch"),
                HostLinkFrame::StatePatch(_)
            ));
        }
    }

    #[test]
    fn rejects_oversized_and_malformed_frames_without_leaking_secrets() {
        let mut runtime = make_runtime();
        let huge = format!(
            r#"{{"frame":"intent_req","intentId":"op_big","domain":"notebook","op":"notebook.search","payload":{{"query":"{}"}}}}"#,
            "x".repeat(MAX_INBOUND_FRAME_BYTES + 64)
        );
        let reply_json = runtime.handle_host_intent(MAIN_WINDOW_LABEL, &huge);
        assert!(reply_json.contains("VALIDATION_ERROR"));
        assert!(!reply_json.contains("xxxx"));

        let bad_secret_req = r#"{"frame":"intent_req","intentId":"op_bad_sec","domain":"vault","op":"vault.updateEndpoint","payload":{"config":{},"writeOnlySecrets":{"apiKey":"super-secret-value-leak-test"},"extraUnknown":1}}"#;
        let bad_reply = runtime.handle_host_intent(MAIN_WINDOW_LABEL, bad_secret_req);
        assert!(bad_reply.contains("VALIDATION_ERROR"));
        assert!(!bad_reply.contains("super-secret-value-leak-test"));
        assert!(!bad_reply.contains("extraUnknown"));
    }

    #[test]
    fn delivery_failure_returns_internal_error_instead_of_silent_ok() {
        let mut runtime = make_runtime();
        runtime.emitter_mut().set_fail_delivery(true);
        let req = r#"{"frame":"intent_req","intentId":"op_ready_fail","domain":"notebook","op":"notebook.ready","payload":{}}"#;

        let reply_json = runtime.handle_host_intent(MAIN_WINDOW_LABEL, req);
        let parsed = parse_and_validate_frame(&reply_json).expect("valid error reply");
        match parsed {
            HostLinkFrame::IntentRes(reply) => {
                assert_eq!(reply.intent_id, "op_ready_fail");
                let err = reply.error().expect("expected error reply");
                assert_eq!(err.code, HostErrorCode::InternalError);
                assert_eq!(err.user_message, MSG_DELIVERY_FAILED);
            }
            other => panic!("expected IntentRes, got {other:?}"),
        }
    }

    #[test]
    fn optional_assistant_callback_handles_ask_and_clear_qa_while_default_stays_unsupported() {
        // Without AI client or callback, notebook.runAssistant still returns UNSUPPORTED_CAPABILITY
        let mut default_rt = make_runtime();
        let ask_raw = r#"{"frame":"intent_req","intentId":"op_ask_default","domain":"notebook","op":"notebook.runAssistant","payload":{"action":"ask","lectureId":"l_1","question":"Summary?"}}"#;
        let default_reply = default_rt.handle_host_intent(MAIN_WINDOW_LABEL, ask_raw);
        assert!(default_reply.contains("UNSUPPORTED_CAPABILITY"));

        // With assistant callback attached, Ask emits NotebookDelta strictly to "main" and ClearQa clears it
        let mut rt =
            make_runtime().with_assistant_callback(Box::new(|question, _ep, _sec, ctx| {
                Ok(format!("Answer to '{question}' (ctx len {})", ctx.len()))
            }));
        let course_res = rt.handle_host_intent(
            MAIN_WINDOW_LABEL,
            r##"{"frame":"intent_req","intentId":"op_c","domain":"notebook","op":"notebook.saveCourse","payload":{"title":"Algorithms","colorHex":"#2563EB"}}"##,
        );
        let course_id = match parse_and_validate_frame(&course_res).unwrap() {
            HostLinkFrame::IntentRes(r) => {
                r.data().unwrap()["courseId"].as_str().unwrap().to_string()
            }
            _ => panic!("expected course reply"),
        };
        let start_req = format!(
            r#"{{"frame":"intent_req","intentId":"op_s","domain":"capture","op":"capture.start","payload":{{"courseId":"{course_id}","title":"Lecture 1"}}}}"#
        );
        let start_res = rt.handle_host_intent(MAIN_WINDOW_LABEL, &start_req);
        let lecture_id = match parse_and_validate_frame(&start_res).unwrap() {
            HostLinkFrame::IntentRes(r) => {
                r.data().unwrap()["lectureId"].as_str().unwrap().to_string()
            }
            _ => panic!("expected capture reply"),
        };

        rt.emitter_mut().drain();
        let ask_req = format!(
            r#"{{"frame":"intent_req","intentId":"op_ask_ok","domain":"notebook","op":"notebook.runAssistant","payload":{{"action":"ask","lectureId":"{lecture_id}","question":"What is O(n)?"}}}}"#
        );
        // Untrusted sibling window is still rejected
        let evil = rt.handle_host_intent("popup", &ask_req);
        assert!(evil.contains("PERMISSION_DENIED"));
        assert!(rt.emitter().frames().is_empty());

        let ok_reply = rt.handle_host_intent(MAIN_WINDOW_LABEL, &ask_req);
        let parsed = parse_and_validate_frame(&ok_reply).expect("valid reply");
        match parsed {
            HostLinkFrame::IntentRes(r) => {
                assert!(r.is_ok());
                let turns = r.data().unwrap()["qaTurns"].as_array().unwrap();
                assert_eq!(turns.len(), 2);
                assert_eq!(turns[0]["role"].as_str(), Some("user"));
                assert_eq!(turns[1]["role"].as_str(), Some("assistant"));
            }
            other => panic!("expected IntentRes, got {other:?}"),
        }
        assert_eq!(rt.emitter().frames().len(), 1);
        assert_eq!(rt.emitter().frames()[0].target_window, MAIN_WINDOW_LABEL);

        rt.emitter_mut().drain();
        let clear_req = format!(
            r#"{{"frame":"intent_req","intentId":"op_clr","domain":"notebook","op":"notebook.runAssistant","payload":{{"action":"clearQa","lectureId":"{lecture_id}"}}}}"#
        );
        let clear_reply = rt.handle_host_intent(MAIN_WINDOW_LABEL, &clear_req);
        assert!(clear_reply.contains("\"ok\":true"));
        assert_eq!(rt.emitter().frames().len(), 1);
    }
}
