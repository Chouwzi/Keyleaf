#![deny(unsafe_code)]

//! Cross-platform desktop shell runtime for Keyleaf (Windows & macOS) built atop `desktop-core`.
//!
//! Provides:
//! - Main-window-scoped `HostLink` v2 IPC command handling (`commands`)
//! - Windows WASAPI `PcmInputPort` adapter with bounded ring & 48 kHz -> 16 kHz normalization (`windows_wasapi`)
//! - macOS CoreAudio Process Tap `PcmInputPort` adapter matching `audio_tap_bridge.h` (`macos_tap`)
//! - Fail-closed OS credential store bridge (`keychain`)
//! - Feature-gated direct updater manifest validation (`updater`, compiled out for Store MSIX via `--no-default-features`)
//! - Jargon-free tray state & menu model derived from `CaptureState` (`tray`)

pub mod commands;
pub mod keychain;
pub mod macos_tap;
pub mod tray;
pub mod updater;
pub mod windows_wasapi;

pub use commands::{
    DesktopAppRuntime, EmitterError, MAIN_WINDOW_LABEL, MAX_INBOUND_FRAME_BYTES,
    MSG_AUDIO_CAPTURE_FAILED, MSG_DELIVERY_FAILED, MSG_WINDOW_ACCESS_DENIED, MainWindowEmitter,
    RecordingMainWindowEmitter, ShellCaptureError, TAURI_HOST_FRAME_EVENT,
    TAURI_HOST_INTENT_COMMAND, handle_host_intent,
};
pub use keychain::{
    CredentialTarget, InMemoryOsSecretStore, KEYCHAIN_SERVICE_NAMESPACE, KeychainError,
    KeychainSecretStore, OsSecretStore,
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
    MSG_WINDOWS_DEVICE_REMOVED, MockWasapiBackend, SOURCE_ID_SYSTEM_LOOPBACK,
    TARGET_SAMPLE_RATE_HZ, WasapiBackend, WasapiError, WindowsWasapiPort, normalize_to_16khz_mono,
    parse_app_loopback_pid,
};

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
];
