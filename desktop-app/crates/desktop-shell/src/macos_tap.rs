//! macOS CoreAudio Process Tap `PcmInputPort` adapter matching `macos-audio-tap/Sources/AudioTapBridge/include/audio_tap_bridge.h`.
//!
//! Exposes `mic_default` (`CaptureSourceKind::Mic`) and `macos_process_tap` (`CaptureSourceKind::System`),
//! mirrors the Swift C-ABI status codes verbatim, and translates `KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED`
//! into `AudioError::PermissionDenied` with jargon-free guidance.

use std::collections::VecDeque;
use std::io;

use desktop_core::{AudioError, CaptureSourceKind, CaptureSourceOption, PcmFrame, PcmInputPort};

use crate::windows_wasapi::{TARGET_SAMPLE_RATE_HZ, normalize_to_16khz_mono};

pub const SOURCE_ID_MIC_DEFAULT: &str = "mic_default";
pub const SOURCE_ID_MACOS_PROCESS_TAP: &str = "macos_process_tap";

/// Canonical C-ABI status constants mirroring `desktop-app/macos-audio-tap/Sources/AudioTapBridge/include/audio_tap_bridge.h`.
pub const KEYLEAF_AUDIO_TAP_OK: i32 = 0;
pub const KEYLEAF_AUDIO_TAP_IDLE: i32 = 1;
pub const KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED: i32 = 2;
pub const KEYLEAF_AUDIO_TAP_INVALID_HANDLE: i32 = -1;
pub const KEYLEAF_AUDIO_TAP_HARDWARE_UNAVAILABLE: i32 = -2;
pub const KEYLEAF_AUDIO_TAP_INVALID_ARGUMENT: i32 = -3;

pub const MSG_MACOS_AUDIO_CAPTURE_DENIED: &str =
    "Allow System Audio Recording for Keyleaf in System Settings, then try again.";

/// Strongly typed representation of `KeyleafAudioTapStatus` from `audio_tap_bridge.h`.
#[repr(i32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioTapStatusCode {
    Ok = KEYLEAF_AUDIO_TAP_OK,
    Idle = KEYLEAF_AUDIO_TAP_IDLE,
    TccSilentFrameDenied = KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED,
    InvalidHandle = KEYLEAF_AUDIO_TAP_INVALID_HANDLE,
    HardwareUnavailable = KEYLEAF_AUDIO_TAP_HARDWARE_UNAVAILABLE,
    InvalidArgument = KEYLEAF_AUDIO_TAP_INVALID_ARGUMENT,
}

impl AudioTapStatusCode {
    pub const fn from_raw(raw: i32) -> Option<Self> {
        match raw {
            KEYLEAF_AUDIO_TAP_OK => Some(Self::Ok),
            KEYLEAF_AUDIO_TAP_IDLE => Some(Self::Idle),
            KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED => Some(Self::TccSilentFrameDenied),
            KEYLEAF_AUDIO_TAP_INVALID_HANDLE => Some(Self::InvalidHandle),
            KEYLEAF_AUDIO_TAP_HARDWARE_UNAVAILABLE => Some(Self::HardwareUnavailable),
            KEYLEAF_AUDIO_TAP_INVALID_ARGUMENT => Some(Self::InvalidArgument),
            _ => None,
        }
    }

    pub const fn as_raw(self) -> i32 {
        self as i32
    }
}

/// Safe Rust seam over `AudioTapBridge.swift` C-ABI (`keyleaf_audio_tap_*`) or mock test backends.
pub trait AudioTapBackend: Send {
    fn start_source(&mut self, source_id: &str) -> AudioTapStatusCode;
    fn poll_status(&mut self) -> AudioTapStatusCode;
    fn read_pcm_frame(&mut self) -> Result<Option<PcmFrame>, AudioTapStatusCode>;
    fn stop(&mut self) -> AudioTapStatusCode;
}

/// Deterministic mock mirroring `AudioTapBridge`'s Silent-Frame TCC Watchdog for cross-OS tests.
#[derive(Debug, Clone)]
pub struct MockAudioTapBackend {
    silent_frame_threshold: u32,
    consecutive_silent_frames: u32,
    status: AudioTapStatusCode,
    active_source: Option<String>,
    queued_frames: VecDeque<PcmFrame>,
    fail_start_with: Option<AudioTapStatusCode>,
}

impl MockAudioTapBackend {
    pub fn new(silent_frame_threshold: u32) -> Self {
        Self {
            silent_frame_threshold: silent_frame_threshold.max(1),
            consecutive_silent_frames: 0,
            status: AudioTapStatusCode::Idle,
            active_source: None,
            queued_frames: VecDeque::new(),
            fail_start_with: None,
        }
    }

    pub fn push_frame(&mut self, frame: PcmFrame) {
        self.queued_frames.push_back(frame);
    }

    pub fn set_start_failure(&mut self, code: Option<AudioTapStatusCode>) {
        self.fail_start_with = code;
    }

    pub fn active_source(&self) -> Option<&str> {
        self.active_source.as_deref()
    }
}

impl AudioTapBackend for MockAudioTapBackend {
    fn start_source(&mut self, source_id: &str) -> AudioTapStatusCode {
        if let Some(err) = self.fail_start_with.take() {
            return err;
        }
        self.active_source = Some(source_id.to_string());
        self.consecutive_silent_frames = 0;
        self.status = AudioTapStatusCode::Ok;
        AudioTapStatusCode::Ok
    }

    fn poll_status(&mut self) -> AudioTapStatusCode {
        self.status
    }

    fn read_pcm_frame(&mut self) -> Result<Option<PcmFrame>, AudioTapStatusCode> {
        if self.status == AudioTapStatusCode::Idle {
            return Err(AudioTapStatusCode::Idle);
        }
        if self.status == AudioTapStatusCode::TccSilentFrameDenied {
            return Err(AudioTapStatusCode::TccSilentFrameDenied);
        }
        let Some(frame) = self.queued_frames.pop_front() else {
            return Ok(None);
        };

        let is_audible = frame
            .samples
            .iter()
            .any(|&s| s.is_finite() && s.abs() >= 1e-5);
        if is_audible {
            self.consecutive_silent_frames = 0;
            self.status = AudioTapStatusCode::Ok;
            Ok(Some(frame))
        } else {
            self.consecutive_silent_frames = self.consecutive_silent_frames.saturating_add(1);
            if self.consecutive_silent_frames >= self.silent_frame_threshold {
                self.status = AudioTapStatusCode::TccSilentFrameDenied;
                return Err(AudioTapStatusCode::TccSilentFrameDenied);
            }
            Ok(Some(frame))
        }
    }

    fn stop(&mut self) -> AudioTapStatusCode {
        self.active_source = None;
        self.consecutive_silent_frames = 0;
        self.status = AudioTapStatusCode::Idle;
        AudioTapStatusCode::Ok
    }
}

/// macOS `PcmInputPort` translating `AudioTapBridge` statuses and silent-frame TCC denials.
pub struct MacosAudioTapPort<B: AudioTapBackend> {
    backend: B,
    active_source: Option<String>,
    last_guidance: Option<&'static str>,
}

impl<B: AudioTapBackend> MacosAudioTapPort<B> {
    pub fn new(backend: B) -> Self {
        Self {
            backend,
            active_source: None,
            last_guidance: None,
        }
    }

    pub fn backend(&self) -> &B {
        &self.backend
    }

    pub fn backend_mut(&mut self) -> &mut B {
        &mut self.backend
    }

    pub fn active_source(&self) -> Option<&str> {
        self.active_source.as_deref()
    }

    /// Returns the most recent jargon-free permission guidance message, if any.
    pub fn last_guidance(&self) -> Option<&'static str> {
        self.last_guidance
    }

    fn map_status_error(&mut self, status: AudioTapStatusCode) -> AudioError {
        match status {
            AudioTapStatusCode::TccSilentFrameDenied => {
                self.active_source = None;
                self.last_guidance = Some(MSG_MACOS_AUDIO_CAPTURE_DENIED);
                let _ = self.backend.stop();
                AudioError::PermissionDenied
            }
            AudioTapStatusCode::Idle => AudioError::NotCapturing,
            AudioTapStatusCode::HardwareUnavailable => {
                self.active_source = None;
                let _ = self.backend.stop();
                AudioError::Io(io::Error::new(
                    io::ErrorKind::NotFound,
                    "macOS audio source is not available",
                ))
            }
            AudioTapStatusCode::InvalidHandle | AudioTapStatusCode::InvalidArgument => {
                self.active_source = None;
                let _ = self.backend.stop();
                AudioError::Io(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "audio capture handle is no longer valid",
                ))
            }
            AudioTapStatusCode::Ok => AudioError::NotCapturing,
        }
    }
}

impl<B: AudioTapBackend> PcmInputPort for MacosAudioTapPort<B> {
    fn list_sources(&self) -> Vec<CaptureSourceOption> {
        vec![
            CaptureSourceOption {
                id: SOURCE_ID_MIC_DEFAULT.to_string(),
                label: "Microphone".to_string(),
                kind: CaptureSourceKind::Mic,
            },
            CaptureSourceOption {
                id: SOURCE_ID_MACOS_PROCESS_TAP.to_string(),
                label: "System Audio".to_string(),
                kind: CaptureSourceKind::System,
            },
        ]
    }

    fn start(&mut self, source_id: &str) -> Result<(), AudioError> {
        if source_id != SOURCE_ID_MIC_DEFAULT && source_id != SOURCE_ID_MACOS_PROCESS_TAP {
            return Err(AudioError::UnknownSource(source_id.to_string()));
        }
        self.last_guidance = None;
        match self.backend.start_source(source_id) {
            AudioTapStatusCode::Ok => {
                self.active_source = Some(source_id.to_string());
                Ok(())
            }
            err => Err(self.map_status_error(err)),
        }
    }

    fn poll_frame(&mut self) -> Result<Option<PcmFrame>, AudioError> {
        if self.active_source.is_none() {
            return Err(AudioError::NotCapturing);
        }
        match self.backend.poll_status() {
            AudioTapStatusCode::Ok => {}
            other => return Err(self.map_status_error(other)),
        }

        match self.backend.read_pcm_frame() {
            Ok(Some(raw)) => {
                let samples =
                    normalize_to_16khz_mono(&raw.samples, raw.sample_rate_hz, raw.channels)?;
                Ok(Some(PcmFrame {
                    samples,
                    sample_rate_hz: TARGET_SAMPLE_RATE_HZ,
                    channels: 1,
                    timestamp_ms: raw.timestamp_ms,
                }))
            }
            Ok(None) => Ok(None),
            Err(status) => Err(self.map_status_error(status)),
        }
    }

    fn stop(&mut self) -> Result<(), AudioError> {
        self.active_source = None;
        let _ = self.backend.stop();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_tcc_silent_frame_denial_to_permission_denied_with_clean_guidance() {
        let mut backend = MockAudioTapBackend::new(3);
        for i in 0..3u64 {
            backend.push_frame(PcmFrame {
                samples: vec![0.0; 320],
                sample_rate_hz: 16_000,
                channels: 1,
                timestamp_ms: (i + 1) * 20,
            });
        }
        let mut port = MacosAudioTapPort::new(backend);
        let sources = port.list_sources();
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].id, SOURCE_ID_MIC_DEFAULT);
        assert_eq!(sources[1].id, SOURCE_ID_MACOS_PROCESS_TAP);

        port.start(SOURCE_ID_MACOS_PROCESS_TAP)
            .expect("start process tap");
        assert!(port.poll_frame().expect("frame 1").is_some());
        assert!(port.poll_frame().expect("frame 2").is_some());

        let err = port
            .poll_frame()
            .expect_err("3rd silent frame must trigger TCC denial");
        assert!(matches!(err, AudioError::PermissionDenied));
        assert_eq!(port.last_guidance(), Some(MSG_MACOS_AUDIO_CAPTURE_DENIED));
        assert!(port.active_source().is_none());
    }

    #[test]
    fn validates_status_codes_and_rejects_unknown_source() {
        assert_eq!(
            AudioTapStatusCode::from_raw(KEYLEAF_AUDIO_TAP_OK),
            Some(AudioTapStatusCode::Ok)
        );
        assert_eq!(
            AudioTapStatusCode::from_raw(KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED),
            Some(AudioTapStatusCode::TccSilentFrameDenied)
        );
        assert_eq!(AudioTapStatusCode::from_raw(999), None);

        let mut port = MacosAudioTapPort::new(MockAudioTapBackend::new(2));
        assert!(matches!(
            port.start("unknown_source"),
            Err(AudioError::UnknownSource(_))
        ));
    }

    #[test]
    fn sanitizes_16khz_mono_non_finite_clamping_and_enforces_frame_bounds() {
        let mut backend = MockAudioTapBackend::new(2);
        backend.push_frame(PcmFrame {
            samples: vec![f32::NAN, f32::INFINITY, -f32::INFINITY, 2.5, -2.5, 0.25],
            sample_rate_hz: 16_000,
            channels: 1,
            timestamp_ms: 20,
        });
        backend.push_frame(PcmFrame {
            samples: vec![0.1; crate::windows_wasapi::MAX_FRAME_SAMPLES + 1],
            sample_rate_hz: 16_000,
            channels: 1,
            timestamp_ms: 40,
        });

        let mut port = MacosAudioTapPort::new(backend);
        port.start(SOURCE_ID_MACOS_PROCESS_TAP).expect("start");

        let sanitized = port
            .poll_frame()
            .expect("sanitized 16k mono frame")
            .expect("some frame");
        assert_eq!(sanitized.samples, vec![0.0, 0.0, 0.0, 1.0, -1.0, 0.25]);

        let oversized_err = port
            .poll_frame()
            .expect_err("oversized 16k mono frame must be rejected");
        assert!(matches!(oversized_err, AudioError::Io(_)));
    }
}
