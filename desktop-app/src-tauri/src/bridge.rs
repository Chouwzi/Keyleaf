//! Pure, testable security and bridge helpers for the Keyleaf Tauri v2 host.
//!
//! Covers:
//! - Safe JS frame delivery script generation (`window.__keyleafTauriHostLinkReceive`)
//! - Fail-closed WebView navigation allowlisting
//! - Sanitized error replies when IPC locks fail or untrusted windows call `host_intent`
//! - Safe lecture `.wav` filename construction
//! - Feature-gated system tray action mapping

use std::path::Path;
use std::time::Duration;

use desktop_core::router::MSG_INVALID_REQUEST;
use desktop_core::{
    CaptureState, HostErrorCode, HostLinkRouter, HostToWebFrame, IntentOp, IntentReply,
    LectureStatus, PcmInputPort, SecretStore, encode_host_to_web_frame, parse_and_validate_intent,
};
use desktop_shell::{
    MAX_INBOUND_FRAME_BYTES, TrayAction, WavFileRecorder, validate_safe_audio_filename,
};
use serde_json::Value;

/// Global callback registered by `web-canvas/src/bridge-client/tauriHostLink.ts`
/// when `withGlobalTauri` is `false`.
pub const TAURI_HOST_LINK_RECEIVE_GLOBAL: &str = "__keyleafTauriHostLinkReceive";

/// Sanitized user-facing fallback error copy matching `tauriHostLink.ts`
/// (zero emojis, zero banned internal jargon).
pub const MSG_HOST_INTERNAL_ERROR: &str =
    "The desktop app could not complete that action. Please try again.";

/// Telemetry polling cadence while actively recording (~20 Hz).
pub const ACTIVE_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Telemetry polling cadence while idle, paused, or finishing.
pub const IDLE_POLL_INTERVAL: Duration = Duration::from_millis(200);

/// Development server port permitted only in debug builds (`127.0.0.1:5173`).
const DEV_SERVER_PORT: u16 = 5173;

/// Builds an injection-safe JavaScript snippet delivering `raw_json` as a string literal
/// to `window.__keyleafTauriHostLinkReceive`.
///
/// Escapes quotes, backslashes, ASCII control characters, `<`, `>`, `&`, `'`, `U+007F`,
/// `U+2028` (line separator), and `U+2029` (paragraph separator) so arbitrary payload bytes
/// can never break out of the JS string literal or close an enclosing `<script>` tag.
pub fn build_js_receive_script(raw_json: &str) -> Result<String, serde_json::Error> {
    let json_literal = serde_json::to_string(raw_json)?;
    let mut escaped = String::with_capacity(json_literal.len() + 16);
    for ch in json_literal.chars() {
        match ch {
            '\'' => escaped.push_str("\\u0027"),
            '<' => escaped.push_str("\\u003c"),
            '>' => escaped.push_str("\\u003e"),
            '&' => escaped.push_str("\\u0026"),
            '\u{007F}' => escaped.push_str("\\u007f"),
            '\u{2028}' => escaped.push_str("\\u2028"),
            '\u{2029}' => escaped.push_str("\\u2029"),
            _ => escaped.push(ch),
        }
    }
    Ok(format!(
        r#"if (typeof window.{TAURI_HOST_LINK_RECEIVE_GLOBAL} === "function") {{ window.{TAURI_HOST_LINK_RECEIVE_GLOBAL}({escaped}); }}"#
    ))
}

/// Fail-closed WebView navigation policy allowing strictly the local Keyleaf app origins:
/// - `tauri://localhost`
/// - `http://tauri.localhost`
/// - `https://tauri.localhost`
/// - `http://127.0.0.1:5173` (only when `allow_dev_server` is `true`, i.e. debug builds)
///
/// Rejects external URLs, host confusion (`tauri.localhost.evil.com`), userinfo (`@`),
/// unexpected ports, backslashes, control characters, and `javascript:` / `file:` / `data:` URLs.
pub fn is_allowed_webview_url(raw_url: &str, allow_dev_server: bool) -> bool {
    if raw_url.is_empty()
        || raw_url
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7F || b == b'\\')
    {
        return false;
    }

    let Some((raw_scheme, after_scheme)) = raw_url.split_once("://") else {
        return false;
    };
    if raw_scheme.is_empty() {
        return false;
    }

    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let raw_authority = &after_scheme[..authority_end];
    if raw_authority.is_empty() || raw_authority.contains('@') {
        return false;
    }

    let Ok(parsed) = tauri::Url::parse(raw_url) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }

    match (parsed.scheme(), parsed.host_str()) {
        ("tauri", Some(host)) if host.eq_ignore_ascii_case("localhost") => {
            parsed.port().is_none()
                && !raw_authority.contains(':')
                && raw_authority.eq_ignore_ascii_case("localhost")
        }
        ("http" | "https", Some("tauri.localhost")) => {
            parsed.port().is_none()
                && !raw_authority.contains(':')
                && raw_authority.eq_ignore_ascii_case("tauri.localhost")
        }
        ("http", Some("127.0.0.1")) if allow_dev_server => {
            parsed.port() == Some(DEV_SERVER_PORT) && raw_authority == "127.0.0.1:5173"
        }
        _ => false,
    }
}

/// Extracts the target `lectureId` when `raw_frame_json` is a valid `capture.stop` intent,
/// returning `None` for any other intent or invalid/oversized frame.
pub fn extract_capture_stop_lecture_id(raw_frame_json: &str) -> Option<String> {
    if raw_frame_json.len() > MAX_INBOUND_FRAME_BYTES {
        return None;
    }
    match parse_and_validate_intent(raw_frame_json) {
        Ok(req) => match req.op {
            IntentOp::CaptureStop(payload) => Some(payload.lecture_id),
            _ => None,
        },
        Err(_) => None,
    }
}

/// Derives a strictly validated `<lecture_id>.wav` filename, returning `None` fail-closed
/// if `lecture_id` contains path traversal, separators, reserved DOS names, or unsafe characters.
pub fn safe_wav_filename_for_lecture(lecture_id: &str) -> Option<String> {
    if lecture_id.is_empty() {
        return None;
    }
    let candidate = format!("{lecture_id}.wav");
    validate_safe_audio_filename(&candidate, &["wav"])
        .ok()
        .map(|()| candidate)
}

/// Recovers and synchronizes a crash-interrupted lecture's WAV duration floor before an idle
/// `capture.stop` finalizes it.
///
/// Validates in SQLite that `lecture_id` exists and has an eligible interrupted status
/// (`Paused | Recording`) before opening `<lecture_id>.wav` in write mode so already-completed
/// or nonexistent lecture IDs never trigger unnecessary filesystem mutation.
pub fn sync_idle_wav_duration_before_stop<S: SecretStore, P: PcmInputPort>(
    router: &mut HostLinkRouter<S, P>,
    audio_dir: &Path,
    lecture_id: &str,
) -> bool {
    if router.build_capture_projection().capture_state != CaptureState::Idle {
        return false;
    }
    let Some(filename) = safe_wav_filename_for_lecture(lecture_id) else {
        return false;
    };
    let is_eligible = matches!(
        router.storage().get_lecture(lecture_id),
        Ok(Some((lecture, _)))
            if matches!(
                lecture.status,
                LectureStatus::Paused | LectureStatus::Recording
            )
    );
    if !is_eligible {
        return false;
    }
    if let Ok(Some(recovered_ms)) =
        WavFileRecorder::recover_existing_duration_ms(audio_dir, &filename)
    {
        return router.sync_idle_lecture_duration_floor(lecture_id, recovered_ms);
    }
    false
}

/// Edge-triggered local WAV recorder action computed by [`WavLifecycleTracker`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WavLifecycleAction<'a> {
    Noop,
    CreateForLecture(&'a str),
    FlushForPause,
    Finalize,
}

/// Tracks per-lecture WAV creation attempts and pause-flush edges so the background
/// capture loop neither loops `File::sync_data()` while paused nor retry-storms failed
/// file creation at 20 Hz.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct WavLifecycleTracker {
    attempted_lecture_id: Option<String>,
    has_active_recorder: bool,
    flushed_for_pause: bool,
}

impl WavLifecycleTracker {
    pub fn plan<'a>(
        &mut self,
        state: CaptureState,
        lecture_id: Option<&'a str>,
    ) -> WavLifecycleAction<'a> {
        match (state, lecture_id) {
            (CaptureState::Recording, Some(lid)) => {
                self.flushed_for_pause = false;
                if self.attempted_lecture_id.as_deref() == Some(lid) {
                    return WavLifecycleAction::Noop;
                }
                self.attempted_lecture_id = Some(lid.to_string());
                self.has_active_recorder = false;
                WavLifecycleAction::CreateForLecture(lid)
            }
            (CaptureState::Paused, Some(lid)) => {
                if self.attempted_lecture_id.as_deref() == Some(lid)
                    && self.has_active_recorder
                    && !self.flushed_for_pause
                {
                    self.flushed_for_pause = true;
                    WavLifecycleAction::FlushForPause
                } else {
                    WavLifecycleAction::Noop
                }
            }
            (CaptureState::Idle, _) | (_, None) => {
                let should_finalize = self.has_active_recorder;
                self.reset();
                if should_finalize {
                    WavLifecycleAction::Finalize
                } else {
                    WavLifecycleAction::Noop
                }
            }
            (CaptureState::Finalizing, Some(_)) => WavLifecycleAction::Noop,
        }
    }

    pub fn mark_recorder_attached(&mut self, attached: bool) {
        self.has_active_recorder = attached;
    }

    pub fn reset(&mut self) {
        self.attempted_lecture_id = None;
        self.has_active_recorder = false;
        self.flushed_for_pause = false;
    }
}

/// Rejects inbound IPC frames exceeding [`MAX_INBOUND_FRAME_BYTES`] before cloning or
/// queuing work onto the blocking thread pool.
pub fn validate_inbound_frame_size(raw_frame_json: &str) -> Option<String> {
    if raw_frame_json.len() > MAX_INBOUND_FRAME_BYTES {
        Some(build_fail_closed_reply_for_id(
            "unknown",
            HostErrorCode::ValidationError,
            MSG_INVALID_REQUEST,
        ))
    } else {
        None
    }
}

/// Builds a sanitized `intent_res` error frame using a pre-validated `intent_id`.
pub fn build_fail_closed_reply_for_id(
    intent_id: impl Into<String>,
    code: HostErrorCode,
    user_message: &str,
) -> String {
    let reply = IntentReply::err(intent_id.into(), code, user_message);
    encode_host_to_web_frame(&HostToWebFrame::from(reply)).unwrap_or_else(|_| {
        format!(
            r#"{{"frame":"intent_res","intentId":"unknown","ok":false,"error":{{"code":"INTERNAL_ERROR","userMessage":"{MSG_HOST_INTERNAL_ERROR}"}}}}"#
        )
    })
}

/// Builds a sanitized `intent_res` error frame without leaking raw inbound input or secrets.
pub fn build_fail_closed_reply(
    raw_frame_json: &str,
    code: HostErrorCode,
    user_message: &str,
) -> String {
    let intent_id = extract_safe_intent_id(raw_frame_json);
    build_fail_closed_reply_for_id(intent_id, code, user_message)
}

/// Maps a native tray menu item ID onto its canonical [`TrayAction`].
///
/// In Microsoft Store MSIX builds (`--no-default-features`), `"check_updates"` returns `None`.
pub fn tray_action_for_id(id: &str) -> Option<TrayAction> {
    match id {
        "open_window" => Some(TrayAction::OpenWindow),
        "start_lecture" => Some(TrayAction::StartLecture),
        "pause_capture" => Some(TrayAction::PauseCapture),
        "resume_capture" => Some(TrayAction::ResumeCapture),
        "end_lecture" => Some(TrayAction::EndLecture),
        #[cfg(feature = "direct-updater")]
        "check_updates" => Some(TrayAction::CheckForUpdates),
        "quit" => Some(TrayAction::Quit),
        _ => None,
    }
}

/// Selects the background capture/telemetry poll interval from the current [`CaptureState`].
pub const fn capture_poll_interval(state: CaptureState) -> Duration {
    match state {
        CaptureState::Recording => ACTIVE_POLL_INTERVAL,
        CaptureState::Idle | CaptureState::Paused | CaptureState::Finalizing => IDLE_POLL_INTERVAL,
    }
}

/// Extracts a bounded (`<= 128` chars), control-char-free `intentId` from a raw frame string,
/// returning `"unknown"` when oversized, malformed, or unsafe.
pub fn extract_safe_intent_id(raw_frame_json: &str) -> String {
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

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use desktop_core::{HostLinkFrame, parse_and_validate_frame};
    use desktop_shell::{
        ALL_TRAY_USER_STRINGS, MAIN_WINDOW_LABEL, MSG_WINDOW_ACCESS_DENIED, TrayMenuModel,
        UpdaterPolicy, is_direct_updater_enabled,
    };

    use super::*;

    fn src_tauri_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    }

    fn desktop_app_dir() -> PathBuf {
        src_tauri_dir().join("..")
    }

    fn repo_root() -> PathBuf {
        desktop_app_dir().join("..")
    }

    fn extract_workspace_package_version(cargo_toml: &str) -> Option<String> {
        let mut in_section = false;
        for line in cargo_toml.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('[') && trimmed.ends_with(']') {
                in_section = trimmed == "[workspace.package]";
                continue;
            }
            if in_section
                && let Some(rest) = trimmed.strip_prefix("version")
                && let Some((_, rhs)) = rest.split_once('=')
            {
                let value = rhs.trim().trim_matches('"');
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
        None
    }

    fn extract_csp_directive<'a>(csp: &'a str, directive: &str) -> Option<&'a str> {
        csp.split(';')
            .map(str::trim)
            .find(|part| part.starts_with(directive))
    }

    #[test]
    fn js_receive_script_escapes_dangerous_characters_and_roundtrips_losslessly() {
        let hostile = concat!(
            r#"{"frame":"telemetry","text":"quote\" single' slash\ "#,
            "newline\n cr\r tab\t nul\0 del\u{007F} ",
            "</script></SCRIPT><!-- --> & ",
            "ls:\u{2028} ps:\u{2029} emoji-free\"}"
        );
        let script = build_js_receive_script(hostile).expect("encode script");

        let prefix = format!(
            r#"if (typeof window.{TAURI_HOST_LINK_RECEIVE_GLOBAL} === "function") {{ window.{TAURI_HOST_LINK_RECEIVE_GLOBAL}("#
        );
        let suffix = "); }";
        assert!(script.starts_with(&prefix));
        assert!(script.ends_with(suffix));

        let literal = &script[prefix.len()..script.len() - suffix.len()];
        assert!(literal.starts_with('"') && literal.ends_with('"'));
        assert!(!literal.contains('\''), "single quotes must be escaped");
        assert!(!literal.contains('<'), "'<' must be escaped");
        assert!(!literal.contains('>'), "'>' must be escaped");
        assert!(!literal.contains("</"), "'</' must never appear raw");
        assert!(!literal.contains('\n'), "raw newline must never appear");
        assert!(!literal.contains('\r'), "raw CR must never appear");
        assert!(!literal.contains('\0'), "raw NUL must never appear");
        assert!(!literal.contains('\u{007F}'), "raw DEL must never appear");
        assert!(
            !literal.contains('\u{2028}'),
            "raw U+2028 must be escaped as \\u2028"
        );
        assert!(
            !literal.contains('\u{2029}'),
            "raw U+2029 must be escaped as \\u2029"
        );
        assert!(literal.contains("\\u003c/script\\u003e"));
        assert!(literal.contains("\\u2028"));
        assert!(literal.contains("\\u2029"));

        let decoded: String =
            serde_json::from_str(literal).expect("JS string literal is valid JSON string");
        assert_eq!(decoded, hostile);
    }

    #[test]
    fn webview_url_allowlist_permits_local_origins_and_rejects_hostile_urls() {
        for allowed in [
            "tauri://localhost",
            "tauri://localhost/",
            "tauri://localhost/index.html",
            "tauri://localhost/index.html?view=live#block_1",
            "http://tauri.localhost",
            "http://tauri.localhost/",
            "http://tauri.localhost/assets/index.js",
            "https://tauri.localhost",
            "https://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "HTTP://TAURI.LOCALHOST/index.html",
            "TAURI://LOCALHOST/",
        ] {
            assert!(
                is_allowed_webview_url(allowed, false),
                "expected release build to allow {allowed}"
            );
            assert!(
                is_allowed_webview_url(allowed, true),
                "expected debug build to allow {allowed}"
            );
        }

        // Dev server permitted strictly in debug builds
        for dev_url in [
            "http://127.0.0.1:5173",
            "http://127.0.0.1:5173/",
            "http://127.0.0.1:5173/src/main.tsx?t=123",
        ] {
            assert!(
                is_allowed_webview_url(dev_url, true),
                "expected debug build to allow {dev_url}"
            );
            assert!(
                !is_allowed_webview_url(dev_url, false),
                "expected release build to reject {dev_url}"
            );
        }

        // Always rejected in both debug and release builds
        for rejected in [
            "",
            " ",
            " http://tauri.localhost/",
            "http://tauri.localhost/ ",
            "http://tauri.localhost/\n",
            "http://tauri.localhost/\0",
            "http://tauri.localhost\\evil",
            "https://example.com/",
            "http://example.com/",
            "http://tauri.localhost.evil.com/",
            "https://tauri.localhost.evil.com/index.html",
            "https://evil.tauri.localhost/",
            "tauri://localhost.evil.com/",
            "tauri://evil.localhost/",
            "http://tauri.localhost@evil.com/",
            "http://user@tauri.localhost/",
            "http://user:pass@tauri.localhost/",
            "http://tauri.localhost:80/",
            "http://tauri.localhost:8080/",
            "https://tauri.localhost:443/",
            "https://tauri.localhost:8443/",
            "tauri://localhost:1234/",
            "https://127.0.0.1:5173/",
            "http://127.0.0.1:5174/",
            "http://127.0.0.1/",
            "http://localhost:5173/",
            "http://127.0.0.1.evil.com:5173/",
            "http://127.0.0.1:5173@evil.com/",
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "file:///C:/Windows/win.ini",
            "file://localhost/etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "blob:http://tauri.localhost/550e8400-e29b-41d4-a716-446655440000",
            "about:blank",
            "tauri:localhost",
        ] {
            assert!(
                !is_allowed_webview_url(rejected, false),
                "expected release build to reject {rejected}"
            );
            assert!(
                !is_allowed_webview_url(rejected, true),
                "expected debug build to reject {rejected}"
            );
        }
    }

    #[test]
    fn crate_version_matches_workspace_cargo_toml_and_tauri_conf() {
        let pkg_version = env!("CARGO_PKG_VERSION");

        let workspace_toml = fs::read_to_string(desktop_app_dir().join("Cargo.toml"))
            .expect("read desktop-app/Cargo.toml");
        let workspace_version = extract_workspace_package_version(&workspace_toml)
            .expect("[workspace.package].version present");
        assert_eq!(pkg_version, workspace_version);

        let tauri_raw = fs::read_to_string(src_tauri_dir().join("tauri.conf.json"))
            .expect("read tauri.conf.json");
        let tauri_json: Value = serde_json::from_str(&tauri_raw).expect("parse tauri.conf.json");
        assert_eq!(tauri_json["version"].as_str(), Some(pkg_version));
    }

    #[test]
    fn updater_policy_and_tray_mapping_match_cargo_features() {
        let menu = TrayMenuModel::from_capture_state(CaptureState::Idle);
        let has_update_item = menu
            .items
            .iter()
            .any(|item| item.action == TrayAction::CheckForUpdates);

        #[cfg(feature = "direct-updater")]
        {
            assert_eq!(UpdaterPolicy::from_build(), UpdaterPolicy::Enabled);
            assert!(is_direct_updater_enabled());
            assert!(has_update_item);
            assert_eq!(
                tray_action_for_id("check_updates"),
                Some(TrayAction::CheckForUpdates)
            );
        }

        #[cfg(not(feature = "direct-updater"))]
        {
            assert_eq!(UpdaterPolicy::from_build(), UpdaterPolicy::DisabledForStore);
            assert!(!is_direct_updater_enabled());
            assert!(!has_update_item);
            assert_eq!(tray_action_for_id("check_updates"), None);
        }

        assert_eq!(
            tray_action_for_id("open_window"),
            Some(TrayAction::OpenWindow)
        );
        assert_eq!(
            tray_action_for_id("start_lecture"),
            Some(TrayAction::StartLecture)
        );
        assert_eq!(
            tray_action_for_id("pause_capture"),
            Some(TrayAction::PauseCapture)
        );
        assert_eq!(
            tray_action_for_id("resume_capture"),
            Some(TrayAction::ResumeCapture)
        );
        assert_eq!(
            tray_action_for_id("end_lecture"),
            Some(TrayAction::EndLecture)
        );
        assert_eq!(tray_action_for_id("quit"), Some(TrayAction::Quit));
        assert_eq!(tray_action_for_id("unknown_action"), None);
    }

    #[test]
    fn tauri_conf_capabilities_and_brand_icons_satisfy_security_invariants() {
        let tauri_raw = fs::read_to_string(src_tauri_dir().join("tauri.conf.json"))
            .expect("read tauri.conf.json");
        let tauri: Value = serde_json::from_str(&tauri_raw).expect("parse tauri.conf.json");

        assert_eq!(tauri["app"]["withGlobalTauri"].as_bool(), Some(false));
        assert_eq!(
            tauri["build"]["frontendDist"].as_str(),
            Some("../../web-canvas/dist")
        );

        let windows = tauri["app"]["windows"].as_array().expect("windows array");
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0]["label"].as_str(), Some(MAIN_WINDOW_LABEL));

        let csp = tauri["app"]["security"]["csp"]
            .as_str()
            .expect("security.csp string");
        assert!(!csp.contains("https:"), "CSP must not allow https: egress");
        assert!(!csp.contains("unsafe-eval"), "CSP must forbid unsafe-eval");
        let script_src = extract_csp_directive(csp, "script-src").expect("script-src directive");
        assert_eq!(script_src, "script-src 'self'");
        let connect_src = extract_csp_directive(csp, "connect-src").expect("connect-src directive");
        assert!(!connect_src.contains("https:"));
        assert!(connect_src.contains("ipc:"));
        assert!(connect_src.contains("http://ipc.localhost"));
        assert!(connect_src.contains("http://127.0.0.1:*"));

        let icons = tauri["bundle"]["icon"]
            .as_array()
            .expect("bundle.icon array");
        assert!(icons.len() >= 4, "expected 32x32, 128x128, ico, png icons");
        for icon in icons {
            let rel = icon.as_str().expect("icon path string");
            let bytes = fs::read(src_tauri_dir().join(rel))
                .unwrap_or_else(|e| panic!("missing icon {rel}: {e}"));
            if rel.ends_with(".png") {
                assert!(
                    bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                    "{rel} must have valid PNG magic header"
                );
            } else if rel.ends_with(".ico") {
                assert!(
                    bytes.starts_with(b"\x00\x00\x01\x00"),
                    "{rel} must have valid ICO magic header"
                );
            } else {
                panic!("unexpected icon extension: {rel}");
            }
        }

        let cap_raw = fs::read_to_string(src_tauri_dir().join("capabilities/main-capability.json"))
            .expect("read main-capability.json");
        let cap: Value = serde_json::from_str(&cap_raw).expect("parse main-capability.json");
        let cap_windows: Vec<&str> = cap["windows"]
            .as_array()
            .expect("windows array")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(cap_windows, vec![MAIN_WINDOW_LABEL]);
        assert!(cap.get("remote").is_none());

        let perms: Vec<&str> = cap["permissions"]
            .as_array()
            .expect("permissions array")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        for forbidden in [
            "core:default",
            "core:event:default",
            "core:event:allow-emit",
            "core:event:allow-emit-to",
        ] {
            assert!(
                !perms.contains(&forbidden),
                "capability must not grant {forbidden}"
            );
        }
    }

    #[test]
    fn fail_closed_reply_and_wav_filename_sanitize_hostile_inputs() {
        let raw = r#"{"frame":"intent_req","intentId":"op_safe_7","payload":{"apiKey":"sk-secret-do-not-echo"}}"#;
        let reply_json = build_fail_closed_reply(
            raw,
            HostErrorCode::PermissionDenied,
            MSG_WINDOW_ACCESS_DENIED,
        );
        assert!(!reply_json.contains("sk-secret-do-not-echo"));
        match parse_and_validate_frame(&reply_json).expect("valid IntentRes") {
            HostLinkFrame::IntentRes(res) => {
                assert_eq!(res.intent_id, "op_safe_7");
                assert_eq!(res.error().unwrap().code, HostErrorCode::PermissionDenied);
            }
            other => panic!("expected IntentRes, got {other:?}"),
        }

        let bad_id = r#"{"intentId":"bad\nid"}"#;
        let fallback_json = build_fail_closed_reply(
            bad_id,
            HostErrorCode::InternalError,
            MSG_HOST_INTERNAL_ERROR,
        );
        match parse_and_validate_frame(&fallback_json).expect("valid fallback IntentRes") {
            HostLinkFrame::IntentRes(res) => assert_eq!(res.intent_id, "unknown"),
            other => panic!("expected IntentRes, got {other:?}"),
        }

        assert_eq!(
            safe_wav_filename_for_lecture("l_1733660000000_1").as_deref(),
            Some("l_1733660000000_1.wav")
        );
        for bad in [
            "",
            "../escape",
            "a/b",
            "a\\b",
            "CON",
            "nul",
            ".hidden",
            "a b",
        ] {
            assert!(
                safe_wav_filename_for_lecture(bad).is_none(),
                "expected bad lecture id '{bad}' to be rejected"
            );
        }
    }

    #[test]
    fn host_user_messages_and_tray_copy_satisfy_ux_lexicon() {
        let raw = fs::read_to_string(repo_root().join("contracts/lexicon/ux-rules.json"))
            .expect("read ux-rules.json");
        let lexicon: Value = serde_json::from_str(&raw).expect("parse ux-rules.json");
        let banned = lexicon["bannedJargon"]
            .as_array()
            .expect("bannedJargon array");

        let mut all_copy: Vec<&str> = vec![MSG_HOST_INTERNAL_ERROR, MSG_WINDOW_ACCESS_DENIED];
        all_copy.extend_from_slice(ALL_TRAY_USER_STRINGS);

        for text in all_copy {
            assert!(!text.trim().is_empty());
            let lower = text.to_lowercase();
            for ch in text.chars() {
                let cp = u32::from(ch);
                assert!(
                    !matches!(
                        cp,
                        0x1F300..=0x1FAFF
                            | 0x2600..=0x27BF
                            | 0x2300..=0x23FF
                            | 0x2B00..=0x2BFF
                            | 0x1F1E6..=0x1F1FF
                            | 0x2139
                            | 0x25B6
                            | 0x2193
                            | 0x2570
                            | 0xFE0E
                            | 0xFE0F
                            | 0x200D
                    ),
                    "copy contains banned emoji: {text}"
                );
            }
            for rule in banned {
                let term = rule["term"].as_str().expect("term");
                let ci = rule["flags"].as_str().unwrap_or("").contains('i');
                let (h, p) = if ci {
                    (lower.as_str(), term.to_lowercase())
                } else {
                    (text, term.to_string())
                };
                if let Some(idx) = h.find(&p) {
                    let end = idx + p.len();
                    let left_ok = h[..idx]
                        .chars()
                        .next_back()
                        .is_none_or(|c| !c.is_alphanumeric() && c != '_');
                    let right_ok = h[end..]
                        .chars()
                        .next()
                        .is_none_or(|c| !c.is_alphanumeric() && c != '_');
                    assert!(
                        !(left_ok && right_ok),
                        "copy '{text}' violates banned jargon term '{term}'"
                    );
                }
            }
        }
    }

    #[test]
    fn poll_interval_is_20hz_while_recording_and_200ms_otherwise() {
        assert_eq!(
            capture_poll_interval(CaptureState::Recording),
            ACTIVE_POLL_INTERVAL
        );
        assert_eq!(
            capture_poll_interval(CaptureState::Idle),
            IDLE_POLL_INTERVAL
        );
        assert_eq!(
            capture_poll_interval(CaptureState::Paused),
            IDLE_POLL_INTERVAL
        );
        assert_eq!(
            capture_poll_interval(CaptureState::Finalizing),
            IDLE_POLL_INTERVAL
        );
    }

    #[test]
    fn wav_lifecycle_tracker_flushes_once_per_pause_and_avoids_create_retry_storms() {
        let mut tracker = WavLifecycleTracker::default();

        // Idle -> Noop
        assert_eq!(
            tracker.plan(CaptureState::Idle, None),
            WavLifecycleAction::Noop
        );

        // Start recording lecture 1 -> single CreateForLecture
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_1")),
            WavLifecycleAction::CreateForLecture("l_1")
        );
        tracker.mark_recorder_attached(true);
        for _ in 0..5 {
            assert_eq!(
                tracker.plan(CaptureState::Recording, Some("l_1")),
                WavLifecycleAction::Noop
            );
        }

        // Pause -> flush ONCE, then Noop on repeated 200 ms polls
        assert_eq!(
            tracker.plan(CaptureState::Paused, Some("l_1")),
            WavLifecycleAction::FlushForPause
        );
        for _ in 0..10 {
            assert_eq!(
                tracker.plan(CaptureState::Paused, Some("l_1")),
                WavLifecycleAction::Noop
            );
        }

        // Resume then pause again -> flush once more on the new pause edge
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_1")),
            WavLifecycleAction::Noop
        );
        assert_eq!(
            tracker.plan(CaptureState::Paused, Some("l_1")),
            WavLifecycleAction::FlushForPause
        );
        assert_eq!(
            tracker.plan(CaptureState::Paused, Some("l_1")),
            WavLifecycleAction::Noop
        );

        // Stop -> single Finalize, then Noop
        assert_eq!(
            tracker.plan(CaptureState::Idle, None),
            WavLifecycleAction::Finalize
        );
        assert_eq!(
            tracker.plan(CaptureState::Idle, None),
            WavLifecycleAction::Noop
        );

        // Failed create for lecture 2 must NOT retry at 20 Hz or flush on pause
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_2")),
            WavLifecycleAction::CreateForLecture("l_2")
        );
        tracker.mark_recorder_attached(false);
        for _ in 0..10 {
            assert_eq!(
                tracker.plan(CaptureState::Recording, Some("l_2")),
                WavLifecycleAction::Noop
            );
        }
        assert_eq!(
            tracker.plan(CaptureState::Paused, Some("l_2")),
            WavLifecycleAction::Noop
        );
        assert_eq!(
            tracker.plan(CaptureState::Idle, None),
            WavLifecycleAction::Noop
        );

        // Subsequent new lecture 3 attempts creation cleanly
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_3")),
            WavLifecycleAction::CreateForLecture("l_3")
        );
        tracker.mark_recorder_attached(true);
        // Direct switch to lecture 4 triggers creation for lecture 4
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_4")),
            WavLifecycleAction::CreateForLecture("l_4")
        );
    }

    #[test]
    fn oversized_inbound_frame_is_rejected_before_blocking_dispatch() {
        let within_limit = "x".repeat(MAX_INBOUND_FRAME_BYTES);
        assert!(validate_inbound_frame_size(&within_limit).is_none());

        let oversized = "x".repeat(MAX_INBOUND_FRAME_BYTES + 1);
        let reply_json =
            validate_inbound_frame_size(&oversized).expect("oversized frame must return error");
        assert!(!reply_json.contains("xxxx"));
        match parse_and_validate_frame(&reply_json).expect("valid IntentRes") {
            HostLinkFrame::IntentRes(res) => {
                assert_eq!(res.intent_id, "unknown");
                let err = res.error().expect("error details");
                assert_eq!(err.code, HostErrorCode::ValidationError);
                assert_eq!(err.user_message, MSG_INVALID_REQUEST);
            }
            other => panic!("expected IntentRes, got {other:?}"),
        }
    }

    #[test]
    fn wav_lifecycle_tracker_reopens_same_lecture_after_stop_and_finalize() {
        let mut tracker = WavLifecycleTracker::default();

        // Session 1: start recording lecture l_1
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_1")),
            WavLifecycleAction::CreateForLecture("l_1")
        );
        tracker.mark_recorder_attached(true);
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_1")),
            WavLifecycleAction::Noop
        );

        // End lecture l_1 -> Finalize and reset tracker
        assert_eq!(
            tracker.plan(CaptureState::Idle, None),
            WavLifecycleAction::Finalize
        );
        assert_eq!(
            tracker.plan(CaptureState::Idle, None),
            WavLifecycleAction::Noop
        );

        // Session 2: resume SAME lecture l_1 -> emits CreateForLecture("l_1") again so
        // main.rs reopens l_1.wav via WavFileRecorder::open_or_create for crash-safe append
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_1")),
            WavLifecycleAction::CreateForLecture("l_1")
        );
        tracker.mark_recorder_attached(true);
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_1")),
            WavLifecycleAction::Noop
        );

        // Pause -> flush once, resume -> noop, stop -> finalize again
        assert_eq!(
            tracker.plan(CaptureState::Paused, Some("l_1")),
            WavLifecycleAction::FlushForPause
        );
        assert_eq!(
            tracker.plan(CaptureState::Recording, Some("l_1")),
            WavLifecycleAction::Noop
        );
        assert_eq!(
            tracker.plan(CaptureState::Idle, None),
            WavLifecycleAction::Finalize
        );
    }

    #[test]
    fn extract_capture_stop_lecture_id_parses_only_valid_capture_stop_intents() {
        let valid = r#"{"frame":"intent_req","intentId":"op_1","domain":"capture","op":"capture.stop","payload":{"lectureId":"l_42"}}"#;
        assert_eq!(
            extract_capture_stop_lecture_id(valid).as_deref(),
            Some("l_42")
        );

        let other_op = r#"{"frame":"intent_req","intentId":"op_2","domain":"capture","op":"capture.pause","payload":{"lectureId":"l_42"}}"#;
        assert_eq!(extract_capture_stop_lecture_id(other_op), None);
        assert_eq!(extract_capture_stop_lecture_id("{invalid"), None);
        let huge = "x".repeat(MAX_INBOUND_FRAME_BYTES + 1);
        assert_eq!(extract_capture_stop_lecture_id(&huge), None);
    }

    #[test]
    fn sync_idle_wav_duration_before_stop_checks_sqlite_eligibility_before_opening_wav() {
        use std::io::Write;
        use std::time::{SystemTime, UNIX_EPOCH};

        use desktop_core::{
            Course, CredentialVault, InMemorySecretStore, Lecture, NullPcmInputPort,
            StorageSyncEngine,
        };

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!(
            "keyleaf_idle_wav_eligibility_{}_{}",
            std::process::id(),
            unique
        ));
        fs::create_dir_all(&temp_dir).expect("create temp audio dir");

        let create_unfinalized_2s_wav = |lecture_id: &str| -> (PathBuf, Vec<u8>) {
            let filename = safe_wav_filename_for_lecture(lecture_id).expect("safe filename");
            let recorder = WavFileRecorder::create(&temp_dir, &filename).expect("create wav");
            let summary = recorder.finalize().expect("finalize empty header");
            let mut file = fs::OpenOptions::new()
                .append(true)
                .open(&summary.path)
                .expect("open for raw append");
            // 2 seconds at 16 kHz PCM16 (64,000 bytes) + 1 trailing odd byte left by a crash
            let mut raw_pcm = vec![0x22u8; 64_001];
            raw_pcm[64_000] = 0x7F;
            file.write_all(&raw_pcm).expect("append unfinalized pcm");
            file.sync_all().expect("sync fixture");
            let before_bytes = fs::read(&summary.path).expect("read fixture bytes");
            (summary.path, before_bytes)
        };

        let mut storage = StorageSyncEngine::open_in_memory().expect("in-memory sqlite");
        storage
            .upsert_course(&Course {
                id: "c_1".into(),
                title: "Systems".into(),
                color_hex: "#2563EB".into(),
                glossary_hint: String::new(),
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_000,
            })
            .expect("insert course");

        let insert_lecture = |storage: &mut StorageSyncEngine, id: &str, status: LectureStatus| {
            storage
                .upsert_lecture(&Lecture {
                    id: id.into(),
                    course_id: "c_1".into(),
                    title: format!("Lecture {id}"),
                    started_at: 1_700_000_000_000,
                    ended_at: (status == LectureStatus::Completed).then_some(1_700_000_010_000),
                    status,
                    duration_ms: 0,
                    audio_path: format!("{id}.wav"),
                })
                .expect("insert lecture");
        };
        insert_lecture(&mut storage, "l_completed", LectureStatus::Completed);
        insert_lecture(&mut storage, "l_paused", LectureStatus::Paused);
        insert_lecture(&mut storage, "l_recording", LectureStatus::Recording);

        let vault = CredentialVault::new(InMemorySecretStore::new());
        let mut router = HostLinkRouter::new(storage, vault, NullPcmInputPort::default());

        // 1. Nonexistent lecture ID -> MUST NOT open/repair the orphan .wav file
        let (orphan_path, orphan_before) = create_unfinalized_2s_wav("l_nonexistent");
        assert!(!sync_idle_wav_duration_before_stop(
            &mut router,
            &temp_dir,
            "l_nonexistent"
        ));
        assert_eq!(fs::read(&orphan_path).expect("read orphan"), orphan_before);

        // 2. COMPLETED lecture -> MUST NOT open/repair its .wav file or alter SQLite duration
        let (completed_path, completed_before) = create_unfinalized_2s_wav("l_completed");
        assert!(!sync_idle_wav_duration_before_stop(
            &mut router,
            &temp_dir,
            "l_completed"
        ));
        assert_eq!(
            fs::read(&completed_path).expect("read completed"),
            completed_before
        );
        let (completed_lec, _) = router
            .storage()
            .get_lecture("l_completed")
            .unwrap()
            .unwrap();
        assert_eq!(completed_lec.duration_ms, 0);

        // 3. PAUSED interrupted lecture -> repairs WAV header & updates SQLite duration to 2,000 ms
        let (paused_path, _) = create_unfinalized_2s_wav("l_paused");
        assert!(sync_idle_wav_duration_before_stop(
            &mut router,
            &temp_dir,
            "l_paused"
        ));
        let paused_after = fs::read(&paused_path).expect("read paused");
        assert_eq!(paused_after.len(), 44 + 64_000);
        assert_eq!(
            u32::from_le_bytes(paused_after[40..44].try_into().unwrap()),
            64_000
        );
        let (paused_lec, _) = router.storage().get_lecture("l_paused").unwrap().unwrap();
        assert_eq!(paused_lec.duration_ms, 2_000);

        // 4. Stale RECORDING lecture -> repairs WAV header & updates SQLite duration to 2,000 ms
        let (rec_path, _) = create_unfinalized_2s_wav("l_recording");
        assert!(sync_idle_wav_duration_before_stop(
            &mut router,
            &temp_dir,
            "l_recording"
        ));
        let rec_after = fs::read(&rec_path).expect("read recording");
        assert_eq!(rec_after.len(), 44 + 64_000);
        let (rec_lec, _) = router
            .storage()
            .get_lecture("l_recording")
            .unwrap()
            .unwrap();
        assert_eq!(rec_lec.duration_ms, 2_000);

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
