use std::fs;
use std::path::PathBuf;

use desktop_core::host_link::{
    CaptureStartPayload, CaptureState, NotebookReadyPayload, SaveCoursePayload,
};
use desktop_core::{
    CredentialVault, HostErrorCode, HostLinkFrame, HostLinkRouter, IntentOp, IntentRequest,
    PcmFrame, StatePatchBody, StorageSyncEngine, parse_and_validate_frame,
};
use desktop_shell::{
    ALL_SHELL_USER_MESSAGES, ALL_TRAY_USER_STRINGS, AUDCLNT_E_DEVICE_INVALIDATED,
    AppLoopbackTarget, DesktopAppRuntime, InMemoryOsSecretStore,
    KEYLEAF_AUDIO_TAP_HARDWARE_UNAVAILABLE, KEYLEAF_AUDIO_TAP_IDLE,
    KEYLEAF_AUDIO_TAP_INVALID_ARGUMENT, KEYLEAF_AUDIO_TAP_INVALID_HANDLE, KEYLEAF_AUDIO_TAP_OK,
    KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED, KeychainSecretStore, MAIN_WINDOW_LABEL,
    MSG_MACOS_AUDIO_CAPTURE_DENIED, MSG_WINDOWS_DEVICE_REMOVED, MacosAudioTapPort,
    MockAudioTapBackend, MockWasapiBackend, RecordingMainWindowEmitter,
    SOURCE_ID_MACOS_PROCESS_TAP, ShellCaptureError, TAURI_HOST_FRAME_EVENT, TrayAction, TrayState,
    UpdaterPolicy, WasapiError, WindowsWasapiPort, handle_host_intent, is_direct_updater_enabled,
};
use serde_json::Value;

fn desktop_app_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn repo_root() -> PathBuf {
    desktop_app_root().join("..")
}

fn contains_word_phrase(haystack: &str, phrase: &str, case_insensitive: bool) -> bool {
    let h = if case_insensitive {
        haystack.to_lowercase()
    } else {
        haystack.to_string()
    };
    let p = if case_insensitive {
        phrase.to_lowercase()
    } else {
        phrase.to_string()
    };
    let mut start = 0usize;
    while let Some(rel) = h[start..].find(&p) {
        let idx = start + rel;
        let end = idx + p.len();
        let left_ok = h[..idx]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_alphanumeric() && c != '_');
        let right_ok = h[end..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_alphanumeric() && c != '_');
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

fn contains_banned_emoji(text: &str) -> bool {
    text.chars().any(|c| {
        let cp = u32::from(c);
        matches!(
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
        )
    })
}

fn assert_clean_ux_copy(label: &str, text: &str, banned: &[Value]) {
    assert!(!text.trim().is_empty(), "{label} must not be blank");
    assert!(
        !contains_banned_emoji(text),
        "{label} contains banned emoji: {text}"
    );
    for rule in banned {
        let term = rule["term"].as_str().expect("term");
        let flags = rule["flags"].as_str().unwrap_or("");
        let case_insensitive = flags.contains('i');
        assert!(
            !contains_word_phrase(text, term, case_insensitive),
            "{label} '{text}' violates banned UX jargon term '{term}'"
        );
    }
}

#[test]
fn shell_tray_and_plist_user_copy_satisfy_canonical_ux_lexicon() {
    let raw = fs::read_to_string(repo_root().join("contracts/lexicon/ux-rules.json"))
        .expect("read ux-rules.json");
    let lexicon: Value = serde_json::from_str(&raw).expect("parse ux-rules.json");
    let banned = lexicon["bannedJargon"]
        .as_array()
        .expect("bannedJargon array");

    for msg in ALL_SHELL_USER_MESSAGES {
        assert_clean_ux_copy("shell userMessage", msg, banned);
    }
    for label in ALL_TRAY_USER_STRINGS {
        assert_clean_ux_copy("tray string", label, banned);
    }

    let info_plist = fs::read_to_string(desktop_app_root().join("src-tauri/Info.plist"))
        .expect("read src-tauri/Info.plist");
    assert!(info_plist.contains("NSMicrophoneUsageDescription"));
    assert!(info_plist.contains("NSAudioCaptureUsageDescription"));
    assert!(
        !contains_banned_emoji(&info_plist),
        "Info.plist must not contain emojis"
    );

    let winget = fs::read_to_string(desktop_app_root().join("packaging/windows/winget.yaml"))
        .expect("read winget.yaml");
    assert!(
        !contains_banned_emoji(&winget),
        "winget.yaml must not contain emojis"
    );

    // Every single canonical bannedJargon term from contracts/lexicon/ux-rules.json must be
    // stripped or filtered when appearing in a raw OS audio device/app label (including punctuated forms).
    for rule in banned {
        let term = rule["term"].as_str().expect("term");
        for synthetic in [
            format!("Microphone {term} Device"),
            format!("USB Mic ({term}/48)"),
            format!("USB-{term}-Mic"),
        ] {
            if let Some(sanitized) = desktop_shell::sanitize_device_label(&synthetic) {
                assert_clean_ux_copy("sanitized device label", &sanitized, banned);
            }
        }
    }
}

#[test]
fn tauri_config_capability_and_entitlements_enforce_hard_security_invariants() {
    let tauri_raw = fs::read_to_string(desktop_app_root().join("src-tauri/tauri.conf.json"))
        .expect("read tauri.conf.json");
    let tauri: Value = serde_json::from_str(&tauri_raw).expect("parse tauri.conf.json");

    assert_eq!(tauri["version"].as_str(), Some("1.5.0"));
    assert_eq!(tauri["identifier"].as_str(), Some("com.keyleaf.desktop"));
    assert_eq!(tauri["app"]["withGlobalTauri"].as_bool(), Some(false));

    let windows = tauri["app"]["windows"].as_array().expect("windows array");
    assert_eq!(windows.len(), 1);
    assert_eq!(windows[0]["label"].as_str(), Some(MAIN_WINDOW_LABEL));

    let csp = tauri["app"]["security"]["csp"]
        .as_str()
        .expect("security.csp string");
    assert!(csp.contains("script-src 'self'"));
    assert!(csp.contains("object-src 'none'"));
    assert!(csp.contains("media-src 'self' blob: http://127.0.0.1:*"));
    assert!(csp.contains("ipc:"));
    assert!(csp.contains("http://ipc.localhost"));
    assert!(csp.contains("http://127.0.0.1:*"));
    assert!(
        !csp.contains("https:"),
        "WebView CSP must not permit arbitrary remote https: egress"
    );
    assert!(!csp.contains("unsafe-eval"));

    let cap_raw =
        fs::read_to_string(desktop_app_root().join("src-tauri/capabilities/main-capability.json"))
            .expect("read main-capability.json");
    let cap: Value = serde_json::from_str(&cap_raw).expect("parse main-capability.json");
    let cap_windows = cap["windows"].as_array().expect("capability windows");
    assert_eq!(cap_windows.len(), 1);
    assert_eq!(cap_windows[0].as_str(), Some(MAIN_WINDOW_LABEL));
    assert!(
        cap.get("remote").is_none(),
        "main-capability must not grant remote origins"
    );

    let perms: Vec<&str> = cap["permissions"]
        .as_array()
        .expect("permissions array")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(perms.contains(&"core:event:allow-listen"));
    for forbidden in [
        "core:default",
        "core:event:default",
        "core:event:allow-emit",
        "core:event:allow-emit-to",
    ] {
        assert!(
            !perms.contains(&forbidden),
            "main-capability must not include overly broad or forgeable permission '{forbidden}'"
        );
    }

    let entitlements = fs::read_to_string(desktop_app_root().join("src-tauri/Entitlements.plist"))
        .expect("read Entitlements.plist");
    assert!(entitlements.contains("com.apple.security.device.audio-input"));
    assert!(
        !entitlements.contains("com.apple.security.app-sandbox"),
        "macOS v1 Developer ID build MUST NOT enable App Sandbox (breaks AudioHardwareCreateProcessTap)"
    );
    assert!(!entitlements.contains("allow-unsigned-executable-memory"));
    assert!(!entitlements.contains("disable-library-validation"));
}

#[test]
fn macos_audio_tap_c_header_matches_rust_abi_constants() {
    let header = fs::read_to_string(
        desktop_app_root()
            .join("macos-audio-tap/Sources/AudioTapBridge/include/audio_tap_bridge.h"),
    )
    .expect("read audio_tap_bridge.h");

    for symbol in [
        "keyleaf_audio_tap_create",
        "keyleaf_audio_tap_start",
        "keyleaf_audio_tap_stop",
        "keyleaf_audio_tap_destroy",
        "keyleaf_audio_tap_push_pcm_for_test",
        "keyleaf_audio_tap_poll_status",
    ] {
        assert!(
            header.contains(symbol),
            "audio_tap_bridge.h missing symbol '{symbol}'"
        );
    }

    let expected_codes = [
        ("KEYLEAF_AUDIO_TAP_OK", KEYLEAF_AUDIO_TAP_OK),
        ("KEYLEAF_AUDIO_TAP_IDLE", KEYLEAF_AUDIO_TAP_IDLE),
        (
            "KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED",
            KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED,
        ),
        (
            "KEYLEAF_AUDIO_TAP_INVALID_HANDLE",
            KEYLEAF_AUDIO_TAP_INVALID_HANDLE,
        ),
        (
            "KEYLEAF_AUDIO_TAP_HARDWARE_UNAVAILABLE",
            KEYLEAF_AUDIO_TAP_HARDWARE_UNAVAILABLE,
        ),
        (
            "KEYLEAF_AUDIO_TAP_INVALID_ARGUMENT",
            KEYLEAF_AUDIO_TAP_INVALID_ARGUMENT,
        ),
    ];
    for (name, val) in expected_codes {
        let needle = format!("{name} = {val}");
        assert!(
            header.contains(&needle),
            "audio_tap_bridge.h must define '{needle}'"
        );
    }
}

#[test]
fn macos_silent_frame_tcc_denial_stops_capture_updates_tray_and_emits_only_to_main() {
    let mut tap_backend = MockAudioTapBackend::new(2);
    tap_backend.push_frame(PcmFrame {
        samples: vec![0.0; 320],
        sample_rate_hz: 16_000,
        channels: 1,
        timestamp_ms: 20,
    });
    tap_backend.push_frame(PcmFrame {
        samples: vec![0.0; 320],
        sample_rate_hz: 16_000,
        channels: 1,
        timestamp_ms: 40,
    });

    let router = HostLinkRouter::new(
        StorageSyncEngine::open_in_memory().expect("storage"),
        CredentialVault::new(KeychainSecretStore::new(InMemoryOsSecretStore::new())),
        MacosAudioTapPort::new(tap_backend),
    );
    let mut runtime = DesktopAppRuntime::new(router, RecordingMainWindowEmitter::new());

    // Ready + create course + start recording on macos_process_tap
    let ready_json = serde_json::to_string(&IntentRequest::new(
        "op_ready",
        IntentOp::NotebookReady(NotebookReadyPayload::default()),
    ))
    .unwrap();
    let _ = handle_host_intent(&mut runtime, MAIN_WINDOW_LABEL, &ready_json);

    let course_json = serde_json::to_string(&IntentRequest::new(
        "op_course",
        IntentOp::NotebookSaveCourse(SaveCoursePayload {
            id: None,
            title: "Operating Systems".to_string(),
            color_hex: "#2563EB".to_string(),
            glossary_hint: None,
        }),
    ))
    .unwrap();
    let course_reply_raw = runtime.handle_host_intent(MAIN_WINDOW_LABEL, &course_json);
    let course_id = match parse_and_validate_frame(&course_reply_raw).unwrap() {
        HostLinkFrame::IntentRes(r) => r.data().unwrap()["courseId"].as_str().unwrap().to_string(),
        _ => panic!("expected IntentRes"),
    };

    let start_json = serde_json::to_string(&IntentRequest::new(
        "op_start",
        IntentOp::CaptureStart(CaptureStartPayload {
            course_id,
            title: Some(Some("Lecture 1".to_string())),
            source_id: Some(Some(SOURCE_ID_MACOS_PROCESS_TAP.to_string())),
        }),
    ))
    .unwrap();
    let start_reply_raw = runtime.handle_host_intent(MAIN_WINDOW_LABEL, &start_json);
    assert!(start_reply_raw.contains("\"ok\":true"));
    assert_eq!(runtime.tray_menu().state, TrayState::Recording);

    // Frame 1 stays active and emits capture telemetry strictly to "main"
    runtime.emitter_mut().drain();
    let t1 = runtime
        .poll_and_emit_capture_telemetry()
        .expect("frame 1 ok");
    assert!(t1.is_some());
    assert_eq!(runtime.emitter().frames().len(), 1);
    assert_eq!(
        runtime.emitter().frames()[0].target_window,
        MAIN_WINDOW_LABEL
    );
    assert_eq!(
        runtime.emitter().frames()[0].event_name,
        TAURI_HOST_FRAME_EVENT
    );

    // Frame 2 triggers TCC silent-frame denial -> stops capture cleanly & emits CaptureReset to "main"
    runtime.emitter_mut().drain();
    let err = runtime
        .poll_and_emit_capture_telemetry()
        .expect_err("frame 2 must fail with PermissionDenied");
    assert_eq!(
        err,
        ShellCaptureError::PermissionDenied(MSG_MACOS_AUDIO_CAPTURE_DENIED)
    );
    assert_eq!(
        runtime.router().pcm_input().last_guidance(),
        Some(MSG_MACOS_AUDIO_CAPTURE_DENIED)
    );
    assert_eq!(runtime.tray_menu().state, TrayState::Idle);

    let denial_frames = runtime.emitter().frames();
    assert!(!denial_frames.is_empty());
    let mut saw_idle_denied_patch = false;
    for emitted in denial_frames {
        assert_eq!(emitted.target_window, MAIN_WINDOW_LABEL);
        if let HostLinkFrame::StatePatch(patch) =
            parse_and_validate_frame(&emitted.frame_json).expect("valid patch")
            && let StatePatchBody::CaptureReset(proj) = &patch.body
        {
            assert_eq!(proj.capture_state, CaptureState::Idle);
            assert!(!proj.permissions.microphone_granted);
            saw_idle_denied_patch = true;
        }
    }
    assert!(
        saw_idle_denied_patch,
        "expected CaptureReset transitioning capture_state=Idle and microphone_granted=false"
    );
}

#[test]
fn windows_wasapi_app_loopback_end_to_end_and_window_isolation() {
    let mut wasapi = MockWasapiBackend::new(vec![
        AppLoopbackTarget::new(4242, "Zoom Workplace").expect("valid pid"),
    ]);
    wasapi.push_raw_frame(PcmFrame {
        samples: vec![0.35; 960 * 2], // 48 kHz stereo -> normalized to 16 kHz mono
        sample_rate_hz: 48_000,
        channels: 2,
        timestamp_ms: 1_200,
    });

    let router = HostLinkRouter::new(
        StorageSyncEngine::open_in_memory().expect("storage"),
        CredentialVault::new(KeychainSecretStore::new(InMemoryOsSecretStore::new())),
        WindowsWasapiPort::new(wasapi),
    );
    let mut runtime = DesktopAppRuntime::new(router, RecordingMainWindowEmitter::new());

    // Sibling webview attempting to hijack intents is rejected with PERMISSION_DENIED
    let evil_reply = runtime.handle_host_intent(
        "sibling-webview",
        r#"{"frame":"intent_req","intentId":"op_hijack","domain":"vault","op":"vault.reset","payload":{}}"#,
    );
    match parse_and_validate_frame(&evil_reply).unwrap() {
        HostLinkFrame::IntentRes(reply) => {
            assert_eq!(reply.error().unwrap().code, HostErrorCode::PermissionDenied);
        }
        _ => panic!("expected IntentRes"),
    }

    // Create course and start app_loopback:4242 capture from "main"
    let course_json = serde_json::to_string(&IntentRequest::new(
        "op_win_c",
        IntentOp::NotebookSaveCourse(SaveCoursePayload {
            id: None,
            title: "Distributed Systems".to_string(),
            color_hex: "#2563EB".to_string(),
            glossary_hint: None,
        }),
    ))
    .unwrap();
    let course_reply = runtime.handle_host_intent(MAIN_WINDOW_LABEL, &course_json);
    let course_id = match parse_and_validate_frame(&course_reply).unwrap() {
        HostLinkFrame::IntentRes(r) => r.data().unwrap()["courseId"].as_str().unwrap().to_string(),
        _ => panic!("expected IntentRes"),
    };

    let start_json = serde_json::to_string(&IntentRequest::new(
        "op_win_start",
        IntentOp::CaptureStart(CaptureStartPayload {
            course_id,
            title: Some(Some("Zoom Seminar".to_string())),
            source_id: Some(Some("app_loopback:4242".to_string())),
        }),
    ))
    .unwrap();
    let start_reply = runtime.handle_host_intent(MAIN_WINDOW_LABEL, &start_json);
    assert!(start_reply.contains("\"ok\":true"));

    runtime.emitter_mut().drain();
    let telemetry = runtime
        .poll_and_emit_capture_telemetry()
        .expect("poll")
        .expect("telemetry emitted");
    assert_eq!(telemetry.kind_name(), "capture");
    assert_eq!(runtime.emitter().frames().len(), 1);
    assert_eq!(
        runtime.emitter().frames()[0].target_window,
        MAIN_WINDOW_LABEL
    );

    // Mid-capture AUDCLNT_E_DEVICE_INVALIDATED (even when backend.close() ALSO fails on the
    // invalidated device) must stop the active lecture, resync tray to Idle, emit CaptureReset
    // strictly to "main", and allow starting a fresh lecture afterwards.
    {
        let backend = runtime.router_mut().pcm_input_mut().backend_mut();
        backend.set_poll_error(Some(WasapiError::from_hresult(
            AUDCLNT_E_DEVICE_INVALIDATED,
        )));
        backend.set_close_error(Some(WasapiError::from_hresult(
            AUDCLNT_E_DEVICE_INVALIDATED,
        )));
    }
    runtime.emitter_mut().drain();
    let err = runtime
        .poll_and_emit_capture_telemetry()
        .expect_err("device removal must return error");
    assert_eq!(err, ShellCaptureError::Audio(MSG_WINDOWS_DEVICE_REMOVED));
    assert!(!err.to_string().contains("0x8889"));
    assert_eq!(runtime.tray_menu().state, TrayState::Idle);
    assert_eq!(
        runtime.router().build_capture_projection().capture_state,
        CaptureState::Idle
    );

    let mut saw_idle_reset = false;
    for emitted in runtime.emitter().frames() {
        assert_eq!(emitted.target_window, MAIN_WINDOW_LABEL);
        if let HostLinkFrame::StatePatch(patch) =
            parse_and_validate_frame(&emitted.frame_json).expect("valid patch")
            && let StatePatchBody::CaptureReset(proj) = &patch.body
            && proj.capture_state == CaptureState::Idle
        {
            saw_idle_reset = true;
        }
    }
    assert!(
        saw_idle_reset,
        "expected CaptureReset transitioning router to Idle after AUDCLNT_E_DEVICE_INVALIDATED"
    );

    // Subsequent capture starts cleanly after device recovers (router is not stuck in Recording)
    runtime
        .router_mut()
        .pcm_input_mut()
        .backend_mut()
        .set_close_error(None);
    let restart_json = serde_json::to_string(&IntentRequest::new(
        "op_win_restart",
        IntentOp::CaptureStart(CaptureStartPayload {
            course_id: runtime
                .router_mut()
                .build_document_projection()
                .active_course_id
                .expect("active course"),
            title: Some(Some("Recovered Session".to_string())),
            source_id: Some(Some("app_loopback:4242".to_string())),
        }),
    ))
    .unwrap();
    let restart_reply = runtime.handle_host_intent(MAIN_WINDOW_LABEL, &restart_json);
    assert!(restart_reply.contains("\"ok\":true"));
    assert_eq!(runtime.tray_menu().state, TrayState::Recording);
}

#[test]
fn feature_flag_controls_updater_policy_and_tray_menu() {
    let menu = desktop_shell::TrayMenuModel::from_capture_state(CaptureState::Idle);
    let has_update_item = menu
        .items
        .iter()
        .any(|item| item.action == TrayAction::CheckForUpdates);

    #[cfg(feature = "direct-updater")]
    {
        assert_eq!(UpdaterPolicy::from_build(), UpdaterPolicy::Enabled);
        assert!(is_direct_updater_enabled());
        assert!(has_update_item);
    }

    #[cfg(not(feature = "direct-updater"))]
    {
        assert_eq!(UpdaterPolicy::from_build(), UpdaterPolicy::DisabledForStore);
        assert!(!is_direct_updater_enabled());
        assert!(!has_update_item);
    }
}

#[test]
fn wav_recorder_integrates_with_authenticated_loopback_range_server() {
    use std::io::{Read, Write};
    use std::net::TcpStream;

    let root = std::env::temp_dir().join(format!("keyleaf_int_wav_srv_{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let paths = desktop_shell::DesktopDataPaths::from_data_dir(&root).expect("paths");
    paths.ensure_initialized().expect("init paths");

    let mut recorder = desktop_shell::WavFileRecorder::create(&paths.audio_dir, "lecture_int.wav")
        .expect("create wav");
    recorder
        .append_f32_samples(&vec![0.25_f32; 16_000])
        .expect("append 1s");
    let summary = recorder.finalize().expect("finalize");
    assert_eq!(summary.total_bytes, 32_044);

    let server = desktop_shell::LoopbackAudioServer::start(&paths.audio_dir).expect("start server");
    let req_path = server.path_for_file("lecture_int.wav").expect("path");
    let mut stream = TcpStream::connect(server.addr()).expect("connect");
    let req = format!(
        "GET {req_path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nRange: bytes=0-43\r\n\r\n",
        server.port()
    );
    stream.write_all(req.as_bytes()).expect("send");
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).expect("read");
    let split = resp.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
    let headers = std::str::from_utf8(&resp[..split]).unwrap();
    let body = &resp[split..];
    assert!(headers.starts_with("HTTP/1.1 206 Partial Content\r\n"));
    assert!(headers.contains("Content-Range: bytes 0-43/32044\r\n"));
    assert_eq!(body.len(), 44);
    assert_eq!(&body[0..4], b"RIFF");
    assert_eq!(&body[8..12], b"WAVE");

    server.shutdown();
    let _ = fs::remove_dir_all(&root);
}
