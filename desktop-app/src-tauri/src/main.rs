#![forbid(unsafe_code)]
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Keyleaf Desktop Tauri v2 entry point (`keyleaf.exe`).
//!
//! Security & architecture invariants:
//! - `#![forbid(unsafe_code)]` across the entire Tauri binary crate.
//! - Cloud sync stays disabled (`cloud_sync: false`); notes and WAV audio remain local.
//! - Zero global event broadcasts: every outbound `HostToWebFrame` targets
//!   window label `"main"` strictly via injection-safe `webview.eval(...)` invoking
//!   `window.__keyleafTauriHostLinkReceive(...)` (required because `withGlobalTauri: false`).
//! - Fail-closed WebView navigation allowlist blocking external origins, host confusion,
//!   `javascript:`, `file:`, `data:`, and popups (`NewWindowResponse::Deny`).
//! - Supports both direct builds (default `direct-updater` feature) and Microsoft Store
//!   MSIX builds (`--no-default-features`, compiling out updater controls completely).

mod bridge;

use std::error::Error;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use desktop_core::host_link::{CaptureStartPayload, CaptureState, LectureIdPayload};
use desktop_core::{HostErrorCode, IntentOp, IntentRequest};
use desktop_shell::app_storage::DesktopDataPaths;
#[cfg(target_os = "windows")]
use desktop_shell::app_storage::{WindowsLiveRuntime, build_windows_live_runtime};
use desktop_shell::{
    EmitterError, MAIN_WINDOW_LABEL, MSG_WINDOW_ACCESS_DENIED, MainWindowEmitter,
    TAURI_HOST_FRAME_EVENT, TrayAction, TrayMenuModel, TrayState, WavFileRecorder,
    handle_host_intent,
};
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, WebviewWindow, WebviewWindowBuilder, Wry};

const TRAY_ICON_ID: &str = "keyleaf-tray";
const MAX_TELEMETRY_POLLS_PER_TICK: usize = 8;
const SHUTDOWN_SLEEP_SLICE: Duration = Duration::from_millis(25);

/// Main-window-pinned [`MainWindowEmitter`].
///
/// Delivers serialized `HostToWebFrame` JSON exclusively to window `"main"` through
/// `window.__keyleafTauriHostLinkReceive(...)` via `webview.eval(...)`. We deliberately
/// use a single targeted sink (and NEVER global broadcasts) to avoid duplicate patch
/// application while keeping `withGlobalTauri: false`.
#[derive(Clone)]
struct TauriMainWindowEmitter {
    app: AppHandle,
}

impl TauriMainWindowEmitter {
    fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl MainWindowEmitter for TauriMainWindowEmitter {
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
        if event_name != TAURI_HOST_FRAME_EVENT {
            return Err(EmitterError::TransportUnavailable(
                "unexpected outbound event channel".to_string(),
            ));
        }
        let Some(webview) = self.app.get_webview_window(MAIN_WINDOW_LABEL) else {
            return Err(EmitterError::TransportUnavailable(
                "main window unavailable".to_string(),
            ));
        };
        let script = bridge::build_js_receive_script(frame_json)
            .map_err(|_| EmitterError::TransportUnavailable("frame serialization failed".into()))?;
        webview
            .eval(&script)
            .map_err(|_| EmitterError::TransportUnavailable("main window delivery failed".into()))
    }
}

#[cfg(target_os = "windows")]
type PlatformRuntime = WindowsLiveRuntime<TauriMainWindowEmitter>;

#[cfg(not(target_os = "windows"))]
struct NonWindowsRuntime {
    runtime: desktop_shell::DesktopAppRuntime<
        desktop_shell::KeychainSecretStore<desktop_shell::InMemoryOsSecretStore>,
        desktop_core::NullPcmInputPort,
        TauriMainWindowEmitter,
    >,
    _audio_server: desktop_shell::LoopbackAudioServer,
    paths: DesktopDataPaths,
}

#[cfg(not(target_os = "windows"))]
type PlatformRuntime = NonWindowsRuntime;

struct RuntimeContainer {
    live: PlatformRuntime,
    wav_lifecycle: bridge::WavLifecycleTracker,
    last_tray_state: Option<TrayState>,
    tray_intent_seq: u64,
}

impl RuntimeContainer {
    #[cfg(target_os = "windows")]
    fn open(
        paths: DesktopDataPaths,
        emitter: TauriMainWindowEmitter,
    ) -> Result<Self, Box<dyn Error>> {
        let live = build_windows_live_runtime(paths, emitter)?;
        let initial_state = live.runtime().tray_menu().state;
        Ok(Self {
            live,
            wav_lifecycle: bridge::WavLifecycleTracker::default(),
            last_tray_state: Some(initial_state),
            tray_intent_seq: 0,
        })
    }

    #[cfg(not(target_os = "windows"))]
    fn open(
        paths: DesktopDataPaths,
        emitter: TauriMainWindowEmitter,
    ) -> Result<Self, Box<dyn Error>> {
        paths.ensure_initialized()?;
        let storage = desktop_core::StorageSyncEngine::open(&paths.db_path)?;
        let vault = desktop_core::CredentialVault::new(desktop_shell::KeychainSecretStore::new(
            desktop_shell::InMemoryOsSecretStore::new(),
        ));
        let capabilities = desktop_core::HostCapabilities {
            cloud_sync: false,
            byok_mode: true,
            assistant_available: true,
        };
        let router = desktop_core::HostLinkRouter::new(
            storage,
            vault,
            desktop_core::NullPcmInputPort::default(),
        )
        .with_capabilities(capabilities);
        let runtime = desktop_shell::DesktopAppRuntime::new(router, emitter)
            .with_ai_client(desktop_shell::DesktopAiClient::new());
        let audio_server = desktop_shell::LoopbackAudioServer::start(&paths.audio_dir)?;
        let initial_state = runtime.tray_menu().state;
        Ok(Self {
            live: NonWindowsRuntime {
                runtime,
                _audio_server: audio_server,
                paths,
            },
            wav_lifecycle: bridge::WavLifecycleTracker::default(),
            last_tray_state: Some(initial_state),
            tray_intent_seq: 0,
        })
    }

    fn audio_dir(&self) -> std::path::PathBuf {
        #[cfg(target_os = "windows")]
        {
            self.live.paths().audio_dir.clone()
        }
        #[cfg(not(target_os = "windows"))]
        {
            self.live.paths.audio_dir.clone()
        }
    }

    fn sync_idle_wav_duration_before_stop(&mut self, lecture_id: &str) {
        let Some(filename) = bridge::safe_wav_filename_for_lecture(lecture_id) else {
            return;
        };
        let audio_dir = self.audio_dir();
        if let Ok(Some(recovered_ms)) =
            WavFileRecorder::recover_existing_duration_ms(&audio_dir, &filename)
        {
            #[cfg(target_os = "windows")]
            let router = self.live.runtime_mut().router_mut();
            #[cfg(not(target_os = "windows"))]
            let router = self.live.runtime.router_mut();
            let _ = router.sync_idle_lecture_duration_floor(lecture_id, recovered_ms);
        }
    }

    fn dispatch_intent(&mut self, caller_window: &str, raw_frame_json: &str) -> String {
        if caller_window == MAIN_WINDOW_LABEL
            && self.capture_state_and_lecture().0 == CaptureState::Idle
            && let Some(stop_lecture_id) = bridge::extract_capture_stop_lecture_id(raw_frame_json)
        {
            self.sync_idle_wav_duration_before_stop(&stop_lecture_id);
        }

        #[cfg(target_os = "windows")]
        let reply = handle_host_intent(self.live.runtime_mut(), caller_window, raw_frame_json);
        #[cfg(not(target_os = "windows"))]
        let reply = handle_host_intent(&mut self.live.runtime, caller_window, raw_frame_json);

        self.sync_wav_recorder();
        reply
    }

    fn capture_state_and_lecture(&self) -> (CaptureState, Option<String>) {
        #[cfg(target_os = "windows")]
        let proj = self.live.runtime().router().build_capture_projection();
        #[cfg(not(target_os = "windows"))]
        let proj = self.live.runtime.router().build_capture_projection();

        (proj.capture_state, proj.lecture_id)
    }

    fn active_course_id(&mut self) -> Option<String> {
        #[cfg(target_os = "windows")]
        {
            self.live
                .runtime_mut()
                .router_mut()
                .build_document_projection()
                .active_course_id
        }
        #[cfg(not(target_os = "windows"))]
        {
            self.live
                .runtime
                .router_mut()
                .build_document_projection()
                .active_course_id
        }
    }

    fn tray_menu(&self) -> TrayMenuModel {
        #[cfg(target_os = "windows")]
        {
            self.live.runtime().tray_menu()
        }
        #[cfg(not(target_os = "windows"))]
        {
            self.live.runtime.tray_menu()
        }
    }

    fn take_pending_tray_update(&mut self) -> Option<TrayMenuModel> {
        let model = self.tray_menu();
        if self.last_tray_state != Some(model.state) {
            self.last_tray_state = Some(model.state);
            Some(model)
        } else {
            None
        }
    }

    fn poll_capture_batch(&mut self) -> CaptureState {
        let (state, _) = self.capture_state_and_lecture();
        if state != CaptureState::Recording {
            self.sync_wav_recorder();
            return state;
        }

        for _ in 0..MAX_TELEMETRY_POLLS_PER_TICK {
            #[cfg(target_os = "windows")]
            let res = self.live.runtime_mut().poll_and_emit_capture_telemetry();
            #[cfg(not(target_os = "windows"))]
            let res = self.live.runtime.poll_and_emit_capture_telemetry();

            match res {
                Ok(Some(_)) => continue,
                Ok(None) | Err(_) => break,
            }
        }

        self.sync_wav_recorder();
        self.capture_state_and_lecture().0
    }

    fn dispatch_internal_tray_op(&mut self, op: IntentOp) {
        self.tray_intent_seq = self.tray_intent_seq.saturating_add(1);
        let req = IntentRequest::new(format!("tray_{}", self.tray_intent_seq), op);
        if let Ok(serialized) = serde_json::to_string(&req) {
            let _ = self.dispatch_intent(MAIN_WINDOW_LABEL, &serialized);
        }
    }

    #[cfg(target_os = "windows")]
    fn sync_wav_recorder(&mut self) {
        let (state, lecture_id) = self.capture_state_and_lecture();
        match self.wav_lifecycle.plan(state, lecture_id.as_deref()) {
            bridge::WavLifecycleAction::CreateForLecture(lid) => {
                if let Some(prev) = self
                    .live
                    .runtime_mut()
                    .router_mut()
                    .pcm_input_mut()
                    .take_wav_recorder()
                {
                    let _ = prev.finalize();
                }
                if let Some(filename) = bridge::safe_wav_filename_for_lecture(lid) {
                    let audio_dir = self.live.paths().audio_dir.clone();
                    match WavFileRecorder::open_or_create(&audio_dir, &filename) {
                        Ok(recorder) => {
                            let recovered_ms = recorder.duration_ms();
                            let floor_raised = {
                                let router = self.live.runtime_mut().router_mut();
                                let raised = router.sync_capture_elapsed_floor(lid, recovered_ms);
                                let _ = router.pcm_input_mut().set_wav_recorder(Some(recorder));
                                raised
                            };
                            self.wav_lifecycle.mark_recorder_attached(true);
                            if floor_raised {
                                let _ = self.live.runtime_mut().emit_capture_and_notebook_resets();
                            }
                        }
                        Err(_) => {
                            self.wav_lifecycle.mark_recorder_attached(false);
                            eprintln!("keyleaf: could not initialize local audio file");
                        }
                    }
                } else {
                    self.wav_lifecycle.mark_recorder_attached(false);
                }
            }
            bridge::WavLifecycleAction::FlushForPause => {
                self.live
                    .runtime_mut()
                    .router_mut()
                    .pcm_input_mut()
                    .flush_wav_recorder();
            }
            bridge::WavLifecycleAction::Finalize => {
                self.finalize_active_wav();
            }
            bridge::WavLifecycleAction::Noop => {}
        }
    }

    #[cfg(not(target_os = "windows"))]
    fn sync_wav_recorder(&mut self) {
        let (state, lecture_id) = self.capture_state_and_lecture();
        let _ = (&self.live.paths.audio_dir, WavFileRecorder::open_or_create);
        if let bridge::WavLifecycleAction::CreateForLecture(_) =
            self.wav_lifecycle.plan(state, lecture_id.as_deref())
        {
            self.wav_lifecycle.mark_recorder_attached(false);
        }
    }

    #[cfg(target_os = "windows")]
    fn finalize_active_wav(&mut self) {
        self.wav_lifecycle.reset();
        if let Some(recorder) = self
            .live
            .runtime_mut()
            .router_mut()
            .pcm_input_mut()
            .take_wav_recorder()
        {
            let _ = recorder.finalize();
        }
    }

    #[cfg(not(target_os = "windows"))]
    fn finalize_active_wav(&mut self) {
        self.wav_lifecycle.reset();
    }

    fn stop_active_capture_for_shutdown(&mut self) {
        let (state, lecture_id) = self.capture_state_and_lecture();
        if state != CaptureState::Idle
            && let Some(lid) = lecture_id
        {
            self.tray_intent_seq = self.tray_intent_seq.saturating_add(1);
            let req = IntentRequest::new(
                format!("shutdown_stop_{}", self.tray_intent_seq),
                IntentOp::CaptureStop(LectureIdPayload { lecture_id: lid }),
            );
            #[cfg(target_os = "windows")]
            let _ = self.live.runtime_mut().router_mut().handle_intent(req);
            #[cfg(not(target_os = "windows"))]
            let _ = self.live.runtime.router_mut().handle_intent(req);
        }
        self.finalize_active_wav();
    }
}

#[derive(Clone)]
struct AppState {
    runtime: Arc<Mutex<RuntimeContainer>>,
    stop_flag: Arc<AtomicBool>,
    telemetry_thread: Arc<Mutex<Option<JoinHandle<()>>>>,
    shutting_down: Arc<AtomicBool>,
}

impl AppState {
    fn new(container: RuntimeContainer) -> Self {
        Self {
            runtime: Arc::new(Mutex::new(container)),
            stop_flag: Arc::new(AtomicBool::new(false)),
            telemetry_thread: Arc::new(Mutex::new(None)),
            shutting_down: Arc::new(AtomicBool::new(false)),
        }
    }

    fn set_telemetry_thread(&self, handle: JoinHandle<()>) {
        if let Ok(mut slot) = self.telemetry_thread.lock() {
            *slot = Some(handle);
        }
    }

    fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::Acquire)
    }

    /// Idempotently stops the background telemetry worker, finishes any active audio capture,
    /// and flushes/finalizes the local WAV recording header to disk.
    fn shutdown(&self) {
        if self.shutting_down.swap(true, Ordering::AcqRel) {
            return;
        }
        self.stop_flag.store(true, Ordering::Release);

        let maybe_handle = match self.telemetry_thread.lock() {
            Ok(mut slot) => slot.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        if let Some(handle) = maybe_handle
            && handle.thread().id() != thread::current().id()
        {
            let _ = handle.join();
        }

        let mut guard = match self.runtime.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.stop_active_capture_for_shutdown();
    }
}

/// Primary `HostLink` v2 IPC command invoked from `web-canvas/src/bridge-client/tauriHostLink.ts`.
///
/// Enforces strict `"main"` window pinning, executes off the UI thread via `spawn_blocking`,
/// syncs local WAV recorder & system tray state, and returns fail-closed sanitized JSON on
/// lock poison or worker failure.
#[tauri::command]
async fn host_intent(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    frame: String,
) -> Result<String, String> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Ok(bridge::build_fail_closed_reply(
            &frame,
            HostErrorCode::PermissionDenied,
            MSG_WINDOW_ACCESS_DENIED,
        ));
    }

    if let Some(size_err_reply) = bridge::validate_inbound_frame_size(&frame) {
        return Ok(size_err_reply);
    }

    let fallback_intent_id = bridge::extract_safe_intent_id(&frame);
    if state.is_shutting_down() {
        return Ok(bridge::build_fail_closed_reply_for_id(
            fallback_intent_id,
            HostErrorCode::InternalError,
            bridge::MSG_HOST_INTERNAL_ERROR,
        ));
    }

    let app = window.app_handle().clone();
    let caller_label = window.label().to_string();
    let shared = state.inner().clone();

    let reply = match tauri::async_runtime::spawn_blocking(move || {
        let (reply, pending_tray) = {
            let Ok(mut guard) = shared.runtime.lock() else {
                return bridge::build_fail_closed_reply(
                    &frame,
                    HostErrorCode::InternalError,
                    bridge::MSG_HOST_INTERNAL_ERROR,
                );
            };
            if shared.is_shutting_down() {
                return bridge::build_fail_closed_reply(
                    &frame,
                    HostErrorCode::InternalError,
                    bridge::MSG_HOST_INTERNAL_ERROR,
                );
            }
            let reply = guard.dispatch_intent(&caller_label, &frame);
            let pending_tray = guard.take_pending_tray_update();
            (reply, pending_tray)
        };

        if let Some(model) = pending_tray {
            apply_tray_menu(&app, &model);
        }
        reply
    })
    .await
    {
        Ok(reply) => reply,
        Err(_) => bridge::build_fail_closed_reply_for_id(
            fallback_intent_id,
            HostErrorCode::InternalError,
            bridge::MSG_HOST_INTERNAL_ERROR,
        ),
    };
    Ok(reply)
}

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn build_tauri_tray_menu(app: &AppHandle, model: &TrayMenuModel) -> tauri::Result<Menu<Wry>> {
    let mut builder = MenuBuilder::new(app);
    for (idx, item) in model.items.iter().enumerate() {
        if idx > 0
            && matches!(item.action, TrayAction::CheckForUpdates | TrayAction::Quit)
            && !matches!(model.items[idx - 1].action, TrayAction::CheckForUpdates)
        {
            builder = builder.separator();
        }
        let menu_item = MenuItemBuilder::with_id(item.id, item.label)
            .enabled(item.enabled)
            .build(app)?;
        builder = builder.item(&menu_item);
    }
    builder.build()
}

fn apply_tray_menu(app: &AppHandle, model: &TrayMenuModel) {
    let app_handle = app.clone();
    let model_owned = model.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray) = app_handle.tray_by_id(TRAY_ICON_ID) {
            if let Ok(menu) = build_tauri_tray_menu(&app_handle, &model_owned) {
                let _ = tray.set_menu(Some(menu));
            }
            let _ = tray.set_tooltip(Some(model_owned.tooltip));
        }
    });
}

fn handle_tray_action(app: &AppHandle, action: TrayAction) {
    match action {
        TrayAction::OpenWindow => focus_main_window(app),
        #[cfg(feature = "direct-updater")]
        TrayAction::CheckForUpdates => focus_main_window(app),
        #[cfg(not(feature = "direct-updater"))]
        TrayAction::CheckForUpdates => {}
        TrayAction::StartLecture => {
            focus_main_window(app);
            let Some(state) = app.try_state::<AppState>().map(|s| s.inner().clone()) else {
                return;
            };
            let app_handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let pending_tray = {
                    let Ok(mut guard) = state.runtime.lock() else {
                        return;
                    };
                    if state.is_shutting_down() {
                        return;
                    }
                    let (cap_state, _) = guard.capture_state_and_lecture();
                    if cap_state == CaptureState::Idle
                        && let Some(course_id) = guard.active_course_id()
                    {
                        guard.dispatch_internal_tray_op(IntentOp::CaptureStart(
                            CaptureStartPayload {
                                course_id,
                                title: None,
                                source_id: None,
                            },
                        ));
                    }
                    guard.take_pending_tray_update()
                };
                if let Some(model) = pending_tray {
                    apply_tray_menu(&app_handle, &model);
                }
            });
        }
        TrayAction::PauseCapture | TrayAction::ResumeCapture | TrayAction::EndLecture => {
            let Some(state) = app.try_state::<AppState>().map(|s| s.inner().clone()) else {
                return;
            };
            let app_handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let pending_tray = {
                    let Ok(mut guard) = state.runtime.lock() else {
                        return;
                    };
                    if state.is_shutting_down() {
                        return;
                    }
                    let (cap_state, lecture_id) = guard.capture_state_and_lecture();
                    if let Some(lid) = lecture_id {
                        match (action, cap_state) {
                            (TrayAction::PauseCapture, CaptureState::Recording) => {
                                guard.dispatch_internal_tray_op(IntentOp::CapturePause(
                                    LectureIdPayload { lecture_id: lid },
                                ));
                            }
                            (TrayAction::ResumeCapture, CaptureState::Paused) => {
                                guard.dispatch_internal_tray_op(IntentOp::CaptureResume(
                                    LectureIdPayload { lecture_id: lid },
                                ));
                            }
                            (
                                TrayAction::EndLecture,
                                CaptureState::Recording | CaptureState::Paused,
                            ) => {
                                guard.dispatch_internal_tray_op(IntentOp::CaptureStop(
                                    LectureIdPayload { lecture_id: lid },
                                ));
                            }
                            _ => {}
                        }
                    }
                    guard.take_pending_tray_update()
                };
                if let Some(model) = pending_tray {
                    apply_tray_menu(&app_handle, &model);
                }
            });
        }
        TrayAction::Quit => {
            let Some(state) = app.try_state::<AppState>().map(|s| s.inner().clone()) else {
                app.exit(0);
                return;
            };
            let app_handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                state.shutdown();
                app_handle.exit(0);
            });
        }
    }
}

fn sleep_interruptible(duration: Duration, stop_flag: &AtomicBool) {
    let mut remaining = duration;
    while !remaining.is_zero() && !stop_flag.load(Ordering::Acquire) {
        let step = remaining.min(SHUTDOWN_SLEEP_SLICE);
        thread::sleep(step);
        remaining = remaining.saturating_sub(step);
    }
}

fn spawn_telemetry_worker(
    app: AppHandle,
    state: AppState,
) -> Result<JoinHandle<()>, std::io::Error> {
    thread::Builder::new()
        .name("keyleaf-capture-telemetry".to_string())
        .spawn(move || {
            while !state.stop_flag.load(Ordering::Acquire) {
                let (next_state, pending_tray) = {
                    let Ok(mut guard) = state.runtime.lock() else {
                        break;
                    };
                    let next_state = guard.poll_capture_batch();
                    let pending_tray = guard.take_pending_tray_update();
                    (next_state, pending_tray)
                };

                if let Some(model) = pending_tray {
                    apply_tray_menu(&app, &model);
                }

                let interval = bridge::capture_poll_interval(next_state);
                sleep_interruptible(interval, &state.stop_flag);
            }
        })
}

fn main() {
    let nav_guard_plugin = tauri::plugin::Builder::<Wry>::new("keyleaf-nav-guard")
        .on_navigation(|_webview, url| {
            bridge::is_allowed_webview_url(url.as_str(), cfg!(debug_assertions))
        })
        .build();

    let app = tauri::Builder::default()
        .plugin(nav_guard_plugin)
        .setup(|app| {
            let paths = DesktopDataPaths::resolve_and_ensure_default()?;
            let emitter = TauriMainWindowEmitter::new(app.handle().clone());
            let container = RuntimeContainer::open(paths, emitter)?;
            let initial_tray = container.tray_menu();
            let app_state = AppState::new(container);
            app.manage(app_state.clone());

            let main_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == MAIN_WINDOW_LABEL)
                .cloned()
                .ok_or("missing main window configuration")?;

            WebviewWindowBuilder::from_config(app.handle(), &main_config)?
                .on_navigation(|url| {
                    bridge::is_allowed_webview_url(url.as_str(), cfg!(debug_assertions))
                })
                .on_new_window(|_url, _features| NewWindowResponse::Deny)
                .build()?;

            let tray_menu = build_tauri_tray_menu(app.handle(), &initial_tray)?;
            let mut tray_builder = TrayIconBuilder::with_id(TRAY_ICON_ID)
                .menu(&tray_menu)
                .tooltip(initial_tray.tooltip)
                .show_menu_on_left_click(false)
                .on_menu_event(|app_handle, event| {
                    if let Some(action) = bridge::tray_action_for_id(event.id().as_ref()) {
                        handle_tray_action(app_handle, action);
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        focus_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder.build(app)?;

            let worker = spawn_telemetry_worker(app.handle().clone(), app_state.clone())?;
            app_state.set_telemetry_thread(worker);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![host_intent])
        .build(tauri::generate_context!());

    match app {
        Ok(app) => {
            app.run(|app_handle, event| {
                if let RunEvent::Exit = event
                    && let Some(state) = app_handle.try_state::<AppState>()
                {
                    state.shutdown();
                }
            });
        }
        Err(err) => {
            eprintln!("keyleaf: failed to start desktop application: {err}");
            std::process::exit(1);
        }
    }
}
