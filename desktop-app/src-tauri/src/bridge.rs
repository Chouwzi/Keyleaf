//! Pure, testable security and bridge helpers for the Keyleaf Tauri v2 host.
//!
//! Covers:
//! - Safe JS frame delivery script generation (`window.__keyleafTauriHostLinkReceive`)
//! - Fail-closed WebView navigation allowlisting
//! - Sanitized error replies when IPC locks fail or untrusted windows call `host_intent`
//! - Safe lecture `.wav` filename construction
//! - Feature-gated system tray action mapping

use std::time::Duration;

use desktop_core::{
    CaptureState, HostErrorCode, HostToWebFrame, IntentReply, encode_host_to_web_frame,
};
use desktop_shell::{MAX_INBOUND_FRAME_BYTES, TrayAction, validate_safe_audio_filename};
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

/// Builds a sanitized `intent_res` error frame without leaking raw inbound input or secrets.
pub fn build_fail_closed_reply(
    raw_frame_json: &str,
    code: HostErrorCode,
    user_message: &str,
) -> String {
    let intent_id = extract_safe_intent_id(raw_frame_json);
    let reply = IntentReply::err(intent_id, code, user_message);
    encode_host_to_web_frame(&HostToWebFrame::from(reply)).unwrap_or_else(|_| {
        format!(
            r#"{{"frame":"intent_res","intentId":"unknown","ok":false,"error":{{"code":"INTERNAL_ERROR","userMessage":"{MSG_HOST_INTERNAL_ERROR}"}}}}"#
        )
    })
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

fn extract_safe_intent_id(raw_frame_json: &str) -> String {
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
}
