//! Windows WASAPI `PcmInputPort` implementation for Keyleaf Desktop.
//!
//! Exposes:
//! - `mic_default` (`CaptureSourceKind::Mic`)
//! - `system_loopback` (`CaptureSourceKind::System`)
//! - Per-process `app_loopback:<pid>` (`CaptureSourceKind::App`) for Windows 10 20348+ / Windows 11
//!
//! Includes a bounded PCM ring buffer, `48 kHz -> 16 kHz` mono decimation & linear resampler,
//! and HRESULT -> `AudioError` mapping for permission denials and hot-unplugged devices.

use std::collections::VecDeque;
use std::io;

use desktop_core::{AudioError, CaptureSourceKind, CaptureSourceOption, PcmFrame, PcmInputPort};
use thiserror::Error;

pub const SOURCE_ID_MIC_DEFAULT: &str = "mic_default";
pub const SOURCE_ID_SYSTEM_LOOPBACK: &str = "system_loopback";
pub const APP_LOOPBACK_PREFIX: &str = "app_loopback:";

pub const TARGET_SAMPLE_RATE_HZ: u32 = 16_000;
pub const MIN_INPUT_SAMPLE_RATE_HZ: u32 = 8_000;
pub const MAX_INPUT_SAMPLE_RATE_HZ: u32 = 192_000;
pub const MAX_INPUT_CHANNELS: u16 = 8;
pub const DEFAULT_RING_CAPACITY_FRAMES: usize = 64;
pub const MAX_RING_CAPACITY_FRAMES: usize = 512;
pub const MAX_FRAME_SAMPLES: usize = 96_000;

/// Standard Windows WASAPI HRESULT error codes mapped into [`WasapiError`].
pub const E_ACCESSDENIED: u32 = 0x8007_0005;
pub const E_INVALIDARG: u32 = 0x8007_0057;
pub const AUDCLNT_E_DEVICE_INVALIDATED: u32 = 0x8889_0004;
pub const AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED: u32 = 0x8889_000E;
pub const AUDCLNT_E_SERVICE_NOT_RUNNING: u32 = 0x8889_0010;

pub const MSG_WINDOWS_AUDIO_DENIED: &str =
    "Allow microphone and audio access in Windows Privacy settings, then try again.";
pub const MSG_WINDOWS_DEVICE_REMOVED: &str =
    "The selected audio device was disconnected. Choose another audio source and try again.";
pub const MSG_WINDOWS_AUDIO_UNAVAILABLE: &str =
    "Audio capture is currently unavailable on this device. Choose another source or try again.";

/// Running desktop application eligible for Windows per-process WASAPI loopback capture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppLoopbackTarget {
    pub pid: u32,
    pub display_name: String,
}

impl AppLoopbackTarget {
    pub fn new(pid: u32, display_name: impl Into<String>) -> Option<Self> {
        if pid == 0 {
            return None;
        }
        let cleaned = display_name.into().trim().to_string();
        let label = if cleaned.is_empty() {
            format!("Application ({pid})")
        } else {
            cleaned
        };
        Some(Self {
            pid,
            display_name: label,
        })
    }

    pub fn source_id(&self) -> String {
        format!("{APP_LOOPBACK_PREFIX}{}", self.pid)
    }

    pub fn to_source_option(&self) -> CaptureSourceOption {
        CaptureSourceOption {
            id: self.source_id(),
            label: self.display_name.clone(),
            kind: CaptureSourceKind::App,
        }
    }
}

/// Strictly parses `"app_loopback:<pid>"`, rejecting zero PIDs, signs, whitespace, or overflow.
pub fn parse_app_loopback_pid(source_id: &str) -> Option<u32> {
    let raw_pid = source_id.strip_prefix(APP_LOOPBACK_PREFIX)?;
    if raw_pid.is_empty() || !raw_pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let pid: u32 = raw_pid.parse().ok()?;
    (pid > 0).then_some(pid)
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum WasapiError {
    #[error("Windows audio permission denied")]
    AccessDenied,
    #[error("Windows audio device was removed or invalidated")]
    DeviceInvalidated,
    #[error("Windows audio device not found: {0}")]
    DeviceNotFound(String),
    #[error("target application process {0} is not available")]
    ProcessNotFound(u32),
    #[error("Windows audio service is not running")]
    AudioServiceStopped,
    #[error("per-process application audio requires Windows 10 21H2 or Windows 11")]
    UnsupportedWindowsBuild,
    #[error("WASAPI operation failed (HRESULT 0x{0:08X})")]
    Hresult(u32),
}

impl WasapiError {
    pub fn from_hresult(hr: u32) -> Self {
        match hr {
            E_ACCESSDENIED => Self::AccessDenied,
            AUDCLNT_E_DEVICE_INVALIDATED => Self::DeviceInvalidated,
            AUDCLNT_E_SERVICE_NOT_RUNNING => Self::AudioServiceStopped,
            other => Self::Hresult(other),
        }
    }

    pub fn into_audio_error(self) -> AudioError {
        match self {
            Self::AccessDenied => AudioError::PermissionDenied,
            Self::DeviceInvalidated => AudioError::Io(io::Error::new(
                io::ErrorKind::BrokenPipe,
                MSG_WINDOWS_DEVICE_REMOVED,
            )),
            Self::DeviceNotFound(id) => AudioError::UnknownSource(id),
            Self::ProcessNotFound(pid) => {
                AudioError::UnknownSource(format!("{APP_LOOPBACK_PREFIX}{pid}"))
            }
            Self::AudioServiceStopped => AudioError::Io(io::Error::new(
                io::ErrorKind::NotConnected,
                MSG_WINDOWS_AUDIO_UNAVAILABLE,
            )),
            Self::UnsupportedWindowsBuild => AudioError::Io(io::Error::new(
                io::ErrorKind::Unsupported,
                "Per-process application capture requires a newer version of Windows.",
            )),
            Self::Hresult(_) => AudioError::Io(io::Error::other(MSG_WINDOWS_AUDIO_UNAVAILABLE)),
        }
    }
}

/// Bounded FIFO frame ring buffer dropping the oldest frame when full (never grows unbounded).
#[derive(Debug, Clone)]
pub struct BoundedPcmRingBuffer {
    capacity: usize,
    frames: VecDeque<PcmFrame>,
    dropped_frames: u64,
}

impl BoundedPcmRingBuffer {
    pub fn new(capacity: usize) -> Self {
        let clamped = capacity.clamp(1, MAX_RING_CAPACITY_FRAMES);
        Self {
            capacity: clamped,
            frames: VecDeque::with_capacity(clamped),
            dropped_frames: 0,
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn len(&self) -> usize {
        self.frames.len()
    }

    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    pub fn dropped_frames(&self) -> u64 {
        self.dropped_frames
    }

    pub fn push(&mut self, frame: PcmFrame) {
        if self.frames.len() >= self.capacity {
            let _ = self.frames.pop_front();
            self.dropped_frames = self.dropped_frames.saturating_add(1);
        }
        self.frames.push_back(frame);
    }

    pub fn pop(&mut self) -> Option<PcmFrame> {
        self.frames.pop_front()
    }

    pub fn clear(&mut self) {
        self.frames.clear();
    }
}

/// Normalizes interleaved float PCM from `input_rate_hz` / `channels` into 16 kHz mono PCM.
///
/// - Replaces non-finite samples (`NaN`/`Inf`) with `0.0` and clamps finite samples to `[-1.0, 1.0]`.
/// - Uses a 3-tap averaging decimation pass for the common `48 kHz -> 16 kHz` WASAPI mix rate
///   to attenuate aliasing above 8 kHz, and linear interpolation for other rates.
pub fn normalize_to_16khz_mono(
    interleaved: &[f32],
    input_rate_hz: u32,
    channels: u16,
) -> Result<Vec<f32>, AudioError> {
    if channels == 0 || channels > MAX_INPUT_CHANNELS {
        return Err(AudioError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("channel count must be in 1..={MAX_INPUT_CHANNELS}"),
        )));
    }
    if !(MIN_INPUT_SAMPLE_RATE_HZ..=MAX_INPUT_SAMPLE_RATE_HZ).contains(&input_rate_hz) {
        return Err(AudioError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("unsupported sample rate {input_rate_hz}"),
        )));
    }
    if interleaved.len() > MAX_FRAME_SAMPLES.saturating_mul(usize::from(channels)) {
        return Err(AudioError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "audio frame exceeds maximum allowed size",
        )));
    }
    if interleaved.is_empty() {
        return Ok(Vec::new());
    }

    let ch = usize::from(channels);
    let frame_count = interleaved.len() / ch;
    let mut mono = Vec::with_capacity(frame_count);
    for frame in interleaved.chunks_exact(ch) {
        let mut sum = 0.0_f32;
        for &sample in frame {
            if sample.is_finite() {
                sum += sample.clamp(-1.0, 1.0);
            }
        }
        mono.push((sum / (ch as f32)).clamp(-1.0, 1.0));
    }

    if input_rate_hz == TARGET_SAMPLE_RATE_HZ {
        return Ok(mono);
    }

    // Fast exact 3:1 box-filtered decimation for standard 48 kHz Windows shared-mode WASAPI audio.
    if input_rate_hz == 48_000 {
        let mut out = Vec::with_capacity(mono.len() / 3);
        for triad in mono.as_chunks::<3>().0 {
            out.push(((triad[0] + triad[1] + triad[2]) / 3.0).clamp(-1.0, 1.0));
        }
        return Ok(out);
    }

    // General linear interpolation resampler for 44.1 kHz, 32 kHz, 24 kHz, 96 kHz, etc.
    let out_len = ((mono.len() as u128 * u128::from(TARGET_SAMPLE_RATE_HZ))
        / u128::from(input_rate_hz)) as usize;
    if out_len == 0 {
        return Ok(Vec::new());
    }

    let ratio = f64::from(input_rate_hz) / f64::from(TARGET_SAMPLE_RATE_HZ);
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src_pos = (i as f64) * ratio;
        let idx0 = (src_pos.floor() as usize).min(mono.len() - 1);
        let idx1 = (idx0 + 1).min(mono.len() - 1);
        let frac = (src_pos - (idx0 as f64)) as f32;
        let sample = mono[idx0] + (mono[idx1] - mono[idx0]) * frac;
        out.push(sample.clamp(-1.0, 1.0));
    }
    Ok(out)
}

/// Low-level WASAPI capture backend trait implemented by native Windows WASAPI wiring or test mocks.
pub trait WasapiBackend: Send {
    fn list_app_targets(&self) -> Vec<AppLoopbackTarget>;
    fn open_mic(&mut self) -> Result<(), WasapiError>;
    fn open_system_loopback(&mut self) -> Result<(), WasapiError>;
    fn open_app_loopback(&mut self, pid: u32) -> Result<(), WasapiError>;
    fn read_raw_frame(&mut self) -> Result<Option<PcmFrame>, WasapiError>;
    fn close(&mut self) -> Result<(), WasapiError>;
}

/// Deterministic in-memory WASAPI backend for cross-platform unit tests.
#[derive(Debug, Default, Clone)]
pub struct MockWasapiBackend {
    app_targets: Vec<AppLoopbackTarget>,
    queued_frames: VecDeque<PcmFrame>,
    next_start_error: Option<WasapiError>,
    next_poll_error: Option<WasapiError>,
    close_error: Option<WasapiError>,
    active_target: Option<String>,
}

impl MockWasapiBackend {
    pub fn new(app_targets: Vec<AppLoopbackTarget>) -> Self {
        Self {
            app_targets,
            queued_frames: VecDeque::new(),
            next_start_error: None,
            next_poll_error: None,
            close_error: None,
            active_target: None,
        }
    }

    pub fn push_raw_frame(&mut self, frame: PcmFrame) {
        self.queued_frames.push_back(frame);
    }

    pub fn set_start_error(&mut self, err: Option<WasapiError>) {
        self.next_start_error = err;
    }

    pub fn set_poll_error(&mut self, err: Option<WasapiError>) {
        self.next_poll_error = err;
    }

    pub fn set_close_error(&mut self, err: Option<WasapiError>) {
        self.close_error = err;
    }

    pub fn active_target(&self) -> Option<&str> {
        self.active_target.as_deref()
    }
}

impl WasapiBackend for MockWasapiBackend {
    fn list_app_targets(&self) -> Vec<AppLoopbackTarget> {
        self.app_targets.clone()
    }

    fn open_mic(&mut self) -> Result<(), WasapiError> {
        if let Some(err) = self.next_start_error.take() {
            return Err(err);
        }
        self.active_target = Some(SOURCE_ID_MIC_DEFAULT.to_string());
        Ok(())
    }

    fn open_system_loopback(&mut self) -> Result<(), WasapiError> {
        if let Some(err) = self.next_start_error.take() {
            return Err(err);
        }
        self.active_target = Some(SOURCE_ID_SYSTEM_LOOPBACK.to_string());
        Ok(())
    }

    fn open_app_loopback(&mut self, pid: u32) -> Result<(), WasapiError> {
        if let Some(err) = self.next_start_error.take() {
            return Err(err);
        }
        if !self.app_targets.iter().any(|t| t.pid == pid) {
            return Err(WasapiError::ProcessNotFound(pid));
        }
        self.active_target = Some(format!("{APP_LOOPBACK_PREFIX}{pid}"));
        Ok(())
    }

    fn read_raw_frame(&mut self) -> Result<Option<PcmFrame>, WasapiError> {
        if let Some(err) = self.next_poll_error.take() {
            return Err(err);
        }
        Ok(self.queued_frames.pop_front())
    }

    fn close(&mut self) -> Result<(), WasapiError> {
        self.active_target = None;
        if let Some(err) = &self.close_error {
            return Err(err.clone());
        }
        Ok(())
    }
}

/// Windows `PcmInputPort` wrapping a [`WasapiBackend`] with bounded buffering and 16 kHz mono output.
pub struct WindowsWasapiPort<B: WasapiBackend> {
    backend: B,
    ring: BoundedPcmRingBuffer,
    active_source: Option<String>,
}

impl<B: WasapiBackend> WindowsWasapiPort<B> {
    pub fn new(backend: B) -> Self {
        Self::with_ring_capacity(backend, DEFAULT_RING_CAPACITY_FRAMES)
    }

    pub fn with_ring_capacity(backend: B, ring_capacity_frames: usize) -> Self {
        Self {
            backend,
            ring: BoundedPcmRingBuffer::new(ring_capacity_frames),
            active_source: None,
        }
    }

    pub fn backend(&self) -> &B {
        &self.backend
    }

    pub fn backend_mut(&mut self) -> &mut B {
        &mut self.backend
    }

    pub fn dropped_frames(&self) -> u64 {
        self.ring.dropped_frames()
    }

    pub fn active_source(&self) -> Option<&str> {
        self.active_source.as_deref()
    }

    /// Drains currently queued backend frames into the bounded normalized ring buffer.
    pub fn pump_available_frames(&mut self) -> Result<usize, AudioError> {
        if self.active_source.is_none() {
            return Err(AudioError::NotCapturing);
        }
        let mut pumped = 0usize;
        // Bound per-pump iterations to ring capacity * 2 so a runaway mock/backend cannot starve the caller.
        let max_reads = self.ring.capacity().saturating_mul(2);
        for _ in 0..max_reads {
            match self.backend.read_raw_frame() {
                Ok(Some(raw)) => {
                    let normalized =
                        normalize_to_16khz_mono(&raw.samples, raw.sample_rate_hz, raw.channels)?;
                    self.ring.push(PcmFrame {
                        samples: normalized,
                        sample_rate_hz: TARGET_SAMPLE_RATE_HZ,
                        channels: 1,
                        timestamp_ms: raw.timestamp_ms,
                    });
                    pumped += 1;
                }
                Ok(None) => break,
                Err(err) => {
                    if matches!(
                        err,
                        WasapiError::AccessDenied
                            | WasapiError::DeviceInvalidated
                            | WasapiError::AudioServiceStopped
                    ) {
                        self.active_source = None;
                        self.ring.clear();
                        let _ = self.backend.close();
                    }
                    return Err(err.into_audio_error());
                }
            }
        }
        Ok(pumped)
    }
}

impl<B: WasapiBackend> PcmInputPort for WindowsWasapiPort<B> {
    fn list_sources(&self) -> Vec<CaptureSourceOption> {
        let mut sources = vec![
            CaptureSourceOption {
                id: SOURCE_ID_MIC_DEFAULT.to_string(),
                label: "Microphone".to_string(),
                kind: CaptureSourceKind::Mic,
            },
            CaptureSourceOption {
                id: SOURCE_ID_SYSTEM_LOOPBACK.to_string(),
                label: "System Audio".to_string(),
                kind: CaptureSourceKind::System,
            },
        ];
        for target in self.backend.list_app_targets() {
            sources.push(target.to_source_option());
        }
        sources
    }

    fn start(&mut self, source_id: &str) -> Result<(), AudioError> {
        if self.active_source.is_some() {
            let _ = self.backend.close();
            self.active_source = None;
        }
        self.ring.clear();

        let open_result = if source_id == SOURCE_ID_MIC_DEFAULT {
            self.backend.open_mic()
        } else if source_id == SOURCE_ID_SYSTEM_LOOPBACK {
            self.backend.open_system_loopback()
        } else if let Some(pid) = parse_app_loopback_pid(source_id) {
            self.backend.open_app_loopback(pid)
        } else {
            return Err(AudioError::UnknownSource(source_id.to_string()));
        };

        open_result.map_err(WasapiError::into_audio_error)?;
        self.active_source = Some(source_id.to_string());
        Ok(())
    }

    fn poll_frame(&mut self) -> Result<Option<PcmFrame>, AudioError> {
        if self.active_source.is_none() {
            return Err(AudioError::NotCapturing);
        }
        if let Some(buffered) = self.ring.pop() {
            return Ok(Some(buffered));
        }
        match self.backend.read_raw_frame() {
            Ok(Some(raw)) => {
                let normalized =
                    normalize_to_16khz_mono(&raw.samples, raw.sample_rate_hz, raw.channels)?;
                Ok(Some(PcmFrame {
                    samples: normalized,
                    sample_rate_hz: TARGET_SAMPLE_RATE_HZ,
                    channels: 1,
                    timestamp_ms: raw.timestamp_ms,
                }))
            }
            Ok(None) => Ok(None),
            Err(err) => {
                if matches!(
                    err,
                    WasapiError::AccessDenied
                        | WasapiError::DeviceInvalidated
                        | WasapiError::AudioServiceStopped
                ) {
                    self.active_source = None;
                    self.ring.clear();
                    let _ = self.backend.close();
                }
                Err(err.into_audio_error())
            }
        }
    }

    fn stop(&mut self) -> Result<(), AudioError> {
        self.active_source = None;
        self.ring.clear();
        let _ = self.backend.close();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_mic_system_and_per_process_app_loopback_sources() {
        let targets = vec![
            AppLoopbackTarget::new(4242, "Zoom Workplace").expect("valid pid"),
            AppLoopbackTarget::new(8080, "Google Chrome").expect("valid pid"),
        ];
        assert!(AppLoopbackTarget::new(0, "System Idle").is_none());

        let port = WindowsWasapiPort::new(MockWasapiBackend::new(targets));
        let sources = port.list_sources();
        assert_eq!(sources.len(), 4);
        assert_eq!(sources[0].id, SOURCE_ID_MIC_DEFAULT);
        assert_eq!(sources[0].kind, CaptureSourceKind::Mic);
        assert_eq!(sources[1].id, SOURCE_ID_SYSTEM_LOOPBACK);
        assert_eq!(sources[1].kind, CaptureSourceKind::System);
        assert_eq!(sources[2].id, "app_loopback:4242");
        assert_eq!(sources[2].kind, CaptureSourceKind::App);
        assert_eq!(sources[3].id, "app_loopback:8080");

        assert_eq!(parse_app_loopback_pid("app_loopback:4242"), Some(4242));
        assert_eq!(parse_app_loopback_pid("app_loopback:0"), None);
        assert_eq!(parse_app_loopback_pid("app_loopback:+12"), None);
        assert_eq!(parse_app_loopback_pid("app_loopback:12abc"), None);
        assert_eq!(parse_app_loopback_pid("mic_default"), None);
    }

    #[test]
    fn normalizes_48khz_stereo_to_16khz_mono_and_handles_non_finite_samples() {
        // 960 stereo frames at 48 kHz = 20 ms -> 320 mono samples at 16 kHz
        let mut stereo_48k = Vec::with_capacity(960 * 2);
        for _ in 0..960 {
            stereo_48k.push(0.5_f32);
            stereo_48k.push(0.1_f32);
        }
        let mono_16k =
            normalize_to_16khz_mono(&stereo_48k, 48_000, 2).expect("resample 48k -> 16k");
        assert_eq!(mono_16k.len(), 320);
        for &s in &mono_16k {
            assert!((s - 0.3).abs() < 1e-5, "expected ~0.3, got {s}");
        }

        // 44.1 kHz linear resampling and NaN/Inf sanitization
        let dirty = vec![f32::NAN, 0.4, f32::INFINITY, 0.4, 2.0, -2.0];
        let cleaned = normalize_to_16khz_mono(&dirty, 44_100, 2).expect("sanitize dirty frame");
        assert!(
            cleaned
                .iter()
                .all(|s| s.is_finite() && (-1.0..=1.0).contains(s))
        );
        assert!(normalize_to_16khz_mono(&[0.1], 16_000, 0).is_err());
        assert!(normalize_to_16khz_mono(&[0.1], 1_000, 1).is_err());
    }

    #[test]
    fn bounded_ring_drops_oldest_frames_and_maps_hresult_errors() {
        let mut backend = MockWasapiBackend::new(vec![
            AppLoopbackTarget::new(1337, "Teams").expect("valid pid"),
        ]);
        for i in 0..5u64 {
            backend.push_raw_frame(PcmFrame {
                samples: vec![0.2; 960], // 48 kHz mono -> 320 samples at 16 kHz
                sample_rate_hz: 48_000,
                channels: 1,
                timestamp_ms: (i + 1) * 20,
            });
        }
        let mut port = WindowsWasapiPort::with_ring_capacity(backend, 3);
        port.start("app_loopback:1337").expect("start app loopback");
        assert_eq!(port.pump_available_frames().expect("pump"), 5);
        assert_eq!(port.dropped_frames(), 2);

        let first = port.poll_frame().expect("poll").expect("frame");
        assert_eq!(first.timestamp_ms, 60);
        assert_eq!(first.sample_rate_hz, TARGET_SAMPLE_RATE_HZ);
        assert_eq!(first.samples.len(), 320);

        // Device removal mid-capture closes backend and maps to BrokenPipe AudioError
        port.backend_mut()
            .set_poll_error(Some(WasapiError::from_hresult(
                AUDCLNT_E_DEVICE_INVALIDATED,
            )));
        let _ = port.poll_frame();
        let _ = port.poll_frame();
        let err = port.poll_frame().expect_err("device invalidated");
        assert!(matches!(err, AudioError::Io(_)));
        assert!(port.active_source().is_none());

        // Access denied HRESULT maps to AudioError::PermissionDenied
        port.backend_mut()
            .set_start_error(Some(WasapiError::from_hresult(E_ACCESSDENIED)));
        assert!(matches!(
            port.start(SOURCE_ID_MIC_DEFAULT),
            Err(AudioError::PermissionDenied)
        ));

        // AudioServiceStopped tears down active capture and best-effort stop() succeeds even if close fails
        port.start(SOURCE_ID_MIC_DEFAULT).expect("restart mic");
        port.backend_mut()
            .set_poll_error(Some(WasapiError::from_hresult(
                AUDCLNT_E_SERVICE_NOT_RUNNING,
            )));
        port.backend_mut()
            .set_close_error(Some(WasapiError::from_hresult(
                AUDCLNT_E_DEVICE_INVALIDATED,
            )));
        let svc_err = port.poll_frame().expect_err("audio service stopped");
        assert!(matches!(svc_err, AudioError::Io(_)));
        assert!(port.active_source().is_none());
        assert!(port.stop().is_ok());

        // Unknown HRESULT maps cleanly without exposing raw hex codes in user-reachable AudioError
        let raw_hr_err = WasapiError::from_hresult(AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED)
            .into_audio_error()
            .to_string();
        assert!(!raw_hr_err.contains("0x8889"));
    }
}
