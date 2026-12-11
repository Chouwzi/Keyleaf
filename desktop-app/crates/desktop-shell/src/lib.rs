#![deny(unsafe_code)]

//! Cross-platform desktop shell runtime for Keyleaf (Windows & macOS) built atop `desktop-core`.
//!
//! Provides:
//! - Main-window-scoped `HostLink` v2 IPC command handling (`commands`)
//! - Windows WASAPI `PcmInputPort` adapter with bounded ring & 48 kHz -> 16 kHz normalization (`windows_wasapi`)
//! - Real Windows WASAPI audio capture backend (`windows_wasapi_live`, `#[cfg(target_os = "windows")]`)
//! - macOS CoreAudio Process Tap `PcmInputPort` adapter matching `audio_tap_bridge.h` (`macos_tap`)
//! - Fail-closed OS credential store bridge (`keychain`) and Windows Credential Manager backend (`keychain_windows`)
//! - Crash-safe local `.wav` recorder & authenticated loopback HTTP Range server (`local_audio_io`)
//! - SSRF-hardened BYOK note server AI client (`ai_client`)
//! - Platform app-data path resolver & Windows live runtime bootstrap (`app_storage`)
//! - Feature-gated direct updater manifest validation (`updater`, compiled out for Store MSIX via `--no-default-features`)
//! - Jargon-free tray state & menu model derived from `CaptureState` (`tray`)

pub mod ai_client;
pub mod app_storage;
pub mod commands;
pub mod keychain;
#[cfg(target_os = "windows")]
pub mod keychain_windows;
pub mod local_audio_io;
pub mod macos_tap;
pub mod tray;
pub mod updater;
pub mod windows_wasapi;
#[cfg(target_os = "windows")]
pub mod windows_wasapi_live;

pub use ai_client::{
    AiClientConfig, AiClientError, AiProviderKind, DEFAULT_CONNECT_TIMEOUT, DEFAULT_HEALTH_TIMEOUT,
    DEFAULT_READ_TIMEOUT, DEFAULT_TOTAL_TIMEOUT, DesktopAiClient, MAX_AUDIO_CHUNK_BYTES,
    MAX_BASE_URL_LEN, MAX_HEADER_VALUE_LEN, MAX_MODEL_NAME_LEN, MAX_PROMPT_TEXT_BYTES,
    MAX_RESPONSE_BODY_BYTES, MSG_AI_AUDIO_INVALID, MSG_AI_AUDIO_TOO_LARGE,
    MSG_AI_BLOCKED_SERVER_ADDRESS, MSG_AI_FORBIDDEN, MSG_AI_INVALID_ACCESS_KEY,
    MSG_AI_INVALID_MODE_NAME, MSG_AI_INVALID_PRIVATE_ACCESS, MSG_AI_INVALID_QUESTION,
    MSG_AI_INVALID_SERVER_ADDRESS, MSG_AI_MODE_NOT_FOUND, MSG_AI_PROMPT_TOO_LARGE,
    MSG_AI_RATE_LIMITED, MSG_AI_REDIRECT_BLOCKED, MSG_AI_REQUEST_TIMED_OUT,
    MSG_AI_RESPONSE_TOO_LARGE, MSG_AI_SERVER_ERROR, MSG_AI_UNAUTHORIZED,
    MSG_AI_UNEXPECTED_RESPONSE, MSG_AI_UNREACHABLE, MSG_AI_UNSUPPORTED_AUDIO_FORMAT,
    ValidatedServerUrl, is_public_ip, is_public_ipv4, is_public_ipv6, validate_model_name,
    validate_server_base_url, validate_visible_ascii_header_value,
};
pub use app_storage::{
    APP_DIR_NAME, APP_DIR_NAME_LINUX, AUDIO_SUBDIR_NAME, AppStorageError, DATABASE_FILENAME,
    DesktopDataPaths, MSG_DATA_DIR_UNAVAILABLE,
};
#[cfg(target_os = "windows")]
pub use app_storage::{WindowsLiveRuntime, build_windows_live_runtime};
pub use commands::{
    AssistantAskCallback, DesktopAppRuntime, EmitterError, MAIN_WINDOW_LABEL,
    MAX_INBOUND_FRAME_BYTES, MSG_AUDIO_CAPTURE_FAILED, MSG_DELIVERY_FAILED,
    MSG_WINDOW_ACCESS_DENIED, MainWindowEmitter, RecordingMainWindowEmitter, ShellCaptureError,
    TAURI_HOST_FRAME_EVENT, TAURI_HOST_INTENT_COMMAND, handle_host_intent,
};
pub use keychain::{
    CredentialTarget, InMemoryOsSecretStore, KEYCHAIN_SERVICE_NAMESPACE, KeychainError,
    KeychainSecretStore, OsSecretStore,
};
#[cfg(target_os = "windows")]
pub use keychain_windows::{
    WINDOWS_MAX_CREDENTIAL_BLOB_BYTES, WindowsCredentialStore, encode_windows_target_name,
};
pub use local_audio_io::{
    AUTH_TOKEN_BYTES, AUTH_TOKEN_HEX_LEN, AudioIoError, LoopbackAudioServer,
    MAX_AUDIO_FILENAME_LEN, MAX_CONCURRENT_CONNECTIONS, MAX_REQUEST_HEADER_BYTES,
    MAX_SERVED_AUDIO_BYTES, MAX_WAV_DATA_BYTES, MSG_AUDIO_FILE_LIMIT_REACHED,
    MSG_AUDIO_STORAGE_UNAVAILABLE, RangeParseError, SOCKET_READ_TIMEOUT, SOCKET_WRITE_TIMEOUT,
    STREAM_BUFFER_BYTES, WAV_BITS_PER_SAMPLE, WAV_BYTE_RATE, WAV_CHANNELS, WAV_HEADER_BYTES,
    WAV_SAMPLE_RATE_HZ, WAV_SYNC_INTERVAL, WAV_SYNC_INTERVAL_BYTES, WavFileRecorder,
    WavRecordingSummary, constant_time_eq, parse_byte_range, validate_safe_audio_filename,
};
pub use macos_tap::{
    AudioTapBackend, AudioTapStatusCode, KEYLEAF_AUDIO_TAP_HARDWARE_UNAVAILABLE,
    KEYLEAF_AUDIO_TAP_IDLE, KEYLEAF_AUDIO_TAP_INVALID_ARGUMENT, KEYLEAF_AUDIO_TAP_INVALID_HANDLE,
    KEYLEAF_AUDIO_TAP_OK, KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED,
    MSG_MACOS_AUDIO_CAPTURE_DENIED, MacosAudioTapPort, MockAudioTapBackend,
    SOURCE_ID_MACOS_PROCESS_TAP, SOURCE_ID_MIC_DEFAULT,
};
pub use tray::{ALL_TRAY_USER_STRINGS, TrayAction, TrayMenuItem, TrayMenuModel, TrayState};
#[cfg(feature = "direct-updater")]
pub use updater::{
    DEFAULT_TRUSTED_UPDATE_HOSTS, DenyAllVerifier, ED25519_PUBLIC_KEY_LEN, ED25519_SIGNATURE_LEN,
    Ed25519Verifier, ParsedUpdateManifest, SemVer, UpdateError, UpdateManifest, VerifiedUpdate,
    canonical_signing_payload, decode_ed25519_signature_base64, parse_and_validate_manifest,
    verify_update_manifest,
};
pub use updater::{UpdaterPolicy, is_direct_updater_enabled};
pub use windows_wasapi::{
    AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED,
    AUDCLNT_E_SERVICE_NOT_RUNNING, AppLoopbackTarget, BoundedPcmRingBuffer,
    DEFAULT_RING_CAPACITY_FRAMES, E_ACCESSDENIED, E_INVALIDARG, MAX_FRAME_SAMPLES,
    MAX_RING_CAPACITY_FRAMES, MSG_WINDOWS_AUDIO_DENIED, MSG_WINDOWS_AUDIO_UNAVAILABLE,
    MSG_WINDOWS_DEVICE_REMOVED, MSG_WINDOWS_UNSUPPORTED_APP_CAPTURE, MockWasapiBackend,
    SOURCE_ID_SYSTEM_LOOPBACK, TARGET_SAMPLE_RATE_HZ, WasapiBackend, WasapiError,
    WasapiSampleFormat, WindowsWasapiPort, decode_pcm_bytes_to_f32, normalize_to_16khz_mono,
    parse_app_loopback_pid, sanitize_device_label,
};
#[cfg(target_os = "windows")]
pub use windows_wasapi_live::{LiveWasapiBackend, list_live_capture_sources};

/// Exhaustive catalog of user-facing strings introduced by `desktop-shell`,
/// verified against `contracts/lexicon/ux-rules.json` in integration tests.
pub const ALL_SHELL_USER_MESSAGES: &[&str] = &[
    MSG_WINDOW_ACCESS_DENIED,
    MSG_DELIVERY_FAILED,
    MSG_AUDIO_CAPTURE_FAILED,
    MSG_MACOS_AUDIO_CAPTURE_DENIED,
    MSG_WINDOWS_AUDIO_DENIED,
    MSG_WINDOWS_AUDIO_UNAVAILABLE,
    MSG_WINDOWS_DEVICE_REMOVED,
    MSG_WINDOWS_UNSUPPORTED_APP_CAPTURE,
    MSG_AUDIO_STORAGE_UNAVAILABLE,
    MSG_AUDIO_FILE_LIMIT_REACHED,
    MSG_DATA_DIR_UNAVAILABLE,
    MSG_AI_INVALID_SERVER_ADDRESS,
    MSG_AI_BLOCKED_SERVER_ADDRESS,
    MSG_AI_INVALID_ACCESS_KEY,
    MSG_AI_INVALID_PRIVATE_ACCESS,
    MSG_AI_INVALID_MODE_NAME,
    MSG_AI_AUDIO_TOO_LARGE,
    MSG_AI_AUDIO_INVALID,
    MSG_AI_UNSUPPORTED_AUDIO_FORMAT,
    MSG_AI_INVALID_QUESTION,
    MSG_AI_PROMPT_TOO_LARGE,
    MSG_AI_UNAUTHORIZED,
    MSG_AI_FORBIDDEN,
    MSG_AI_MODE_NOT_FOUND,
    MSG_AI_RATE_LIMITED,
    MSG_AI_SERVER_ERROR,
    MSG_AI_REDIRECT_BLOCKED,
    MSG_AI_RESPONSE_TOO_LARGE,
    MSG_AI_UNEXPECTED_RESPONSE,
    MSG_AI_REQUEST_TIMED_OUT,
    MSG_AI_UNREACHABLE,
];
