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

use crate::local_audio_io::WavFileRecorder;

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
pub const MSG_WINDOWS_UNSUPPORTED_APP_CAPTURE: &str =
    "Per-process application capture requires a newer version of Windows.";

/// Supported sample layouts decoded from Windows WASAPI capture buffers into `f32` frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WasapiSampleFormat {
    Float32,
    Pcm16,
    Pcm24Packed,
    /// 32-bit signed PCM (including WASAPI MSB-justified 24-in-32 container formats).
    Pcm32,
}

impl WasapiSampleFormat {
    pub const fn bytes_per_sample(self) -> usize {
        match self {
            Self::Pcm16 => 2,
            Self::Pcm24Packed => 3,
            Self::Float32 | Self::Pcm32 => 4,
        }
    }
}

/// Decodes little-endian interleaved WASAPI capture bytes into finite, clamped `[-1.0, 1.0]` `f32` samples.
pub fn decode_pcm_bytes_to_f32(
    raw_bytes: &[u8],
    format: WasapiSampleFormat,
    channels: u16,
) -> Result<Vec<f32>, AudioError> {
    if channels == 0 || channels > MAX_INPUT_CHANNELS {
        return Err(AudioError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid channel count",
        )));
    }
    let bps = format.bytes_per_sample();
    let frame_bytes = bps
        .checked_mul(usize::from(channels))
        .ok_or_else(|| AudioError::Io(io::Error::new(io::ErrorKind::InvalidInput, "overflow")))?;
    if raw_bytes.is_empty() {
        return Ok(Vec::new());
    }
    if !raw_bytes.len().is_multiple_of(frame_bytes) {
        return Err(AudioError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "audio byte slice is not aligned to channel frame size",
        )));
    }
    let frame_count = raw_bytes.len() / frame_bytes;
    if frame_count > MAX_FRAME_SAMPLES {
        return Err(AudioError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "audio frame exceeds maximum allowed size",
        )));
    }
    let total_samples = frame_count * usize::from(channels);
    let mut out = Vec::with_capacity(total_samples);
    match format {
        WasapiSampleFormat::Float32 => {
            for &chunk in raw_bytes.as_chunks::<4>().0 {
                let v = f32::from_le_bytes(chunk);
                out.push(if v.is_finite() {
                    v.clamp(-1.0, 1.0)
                } else {
                    0.0
                });
            }
        }
        WasapiSampleFormat::Pcm16 => {
            for &chunk in raw_bytes.as_chunks::<2>().0 {
                let v = i16::from_le_bytes(chunk);
                out.push((f32::from(v) / 32_768.0).clamp(-1.0, 1.0));
            }
        }
        WasapiSampleFormat::Pcm24Packed => {
            for &chunk in raw_bytes.as_chunks::<3>().0 {
                let raw =
                    i32::from(chunk[0]) | (i32::from(chunk[1]) << 8) | (i32::from(chunk[2]) << 16);
                // Sign-extend 24-bit two's complement into 32-bit signed integer.
                let signed = (raw << 8) >> 8;
                out.push(((f64::from(signed)) / 8_388_608.0).clamp(-1.0, 1.0) as f32);
            }
        }
        WasapiSampleFormat::Pcm32 => {
            for &chunk in raw_bytes.as_chunks::<4>().0 {
                let v = i32::from_le_bytes(chunk);
                out.push((f64::from(v) / 2_147_483_648.0).clamp(-1.0, 1.0) as f32);
            }
        }
    }
    Ok(out)
}

/// Sanitizes and filters Windows audio endpoint / application labels against control chars,
/// emojis, internal virtual-driver markers, and banned UX lexicon terms.
pub fn sanitize_device_label(raw: &str) -> Option<String> {
    const MAX_LABEL_CHARS: usize = 80;
    const VIRTUAL_DROP_SUBSTRINGS: &[&str] = &[
        "vb-audio",
        "voicemeeter",
        "stereo mix",
        "wave out mix",
        "virtual cable",
        "loopback",
        "wasapi",
        "wdm-ks",
        "ksproxy",
    ];
    const BANNED_TOKENS_CI: &[&str] = &[
        "vad",
        "silero",
        "opus",
        "ogg",
        "pcm",
        "codec",
        "codecs",
        "bitrate",
        "khz",
        "dbfs",
        "rms",
        "hpf",
        "agc",
        "isclientsilenced",
        "audiorecordingcallback",
        "wakelock",
        "foregroundservice",
        "freecess",
        "buffer",
        "buffers",
        "fsync",
        "muxer",
        "fts5",
        "sqlite",
        "room",
        "database",
        "chunk",
        "chunks",
        "segment",
        "segments",
        "batch",
        "batches",
        "outbox",
        "queue",
        "queues",
        "fifo",
        "drainer",
        "conflict",
        "conflicts",
        "race",
        "superseded",
        "dead-letter",
        "consolidator",
        "token",
        "tokens",
        "ttft",
        "endpoint",
        "endpoints",
        "bearer",
        "latency",
        "cf-access",
        "cf-access-client-id",
        "cf-access-client-secret",
        "webmessageport",
        "webmessage",
        "bridge",
        "hydrate",
        "renderprocessgone",
        "draft",
        "drafts",
        "stable",
        "retracted",
        "markdown",
        "md",
        "prosemirror",
        "tiptap",
        "nodeview",
        "atom",
        "katex",
        "latex",
        "shiki",
        "json",
        "schema",
        "payload",
        "payloads",
        "http500",
        "stacktrace",
        "exception",
        "exceptions",
        "timeout",
        "timeouts",
        "tls",
        "ssl",
        "certificate",
        "certificates",
    ];
    const BANNED_PHRASES_CI: &[&str] = &[
        "speech threshold",
        "wake lock",
        "foreground service",
        "ring buffer",
        "audio bookmark",
        "expected revision",
        "idle consolidator",
        "single live writer",
        "live model",
        "consolidator model",
        "max tokens",
        "reasoning tokens",
        "prompt hint",
        "glossary hint",
        "system prompt",
        "context window",
        "base url",
        "api key",
        "bearer token",
        "cloudflare access",
        "cf access",
        "dead letter",
        "user locked",
        "syntax ast",
        "raw tex",
        "http 500",
        "stack trace",
    ];

    let mut stripped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let cp = u32::from(ch);
        let is_emoji_or_format = matches!(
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
                | 0x061C
                | 0x200B..=0x200F
                | 0x202A..=0x202E
                | 0x2060..=0x206F
                | 0xFEFF
                | 0xE0000..=0xE007F
        );
        if ch.is_control() || is_emoji_or_format {
            stripped.push(' ');
        } else {
            stripped.push(ch);
        }
    }

    let lower = stripped.to_lowercase();
    if VIRTUAL_DROP_SUBSTRINGS
        .iter()
        .any(|marker| lower.contains(marker))
    {
        return None;
    }

    let is_banned_token = |tok: &str| -> bool {
        if tok.is_empty() {
            return false;
        }
        let is_case_sensitive_banned = matches!(tok, "WAL" | "CAS" | "AST" | "401");
        if is_case_sensitive_banned {
            return true;
        }
        let tok_lower = tok.to_lowercase();
        BANNED_TOKENS_CI.contains(&tok_lower.as_str())
    };

    let mut kept_words: Vec<&str> = Vec::new();
    for word in stripped.split_whitespace() {
        let core = word.trim_matches(|c: char| !c.is_alphanumeric() && c != '_');
        if core.is_empty() {
            continue;
        }
        if is_banned_token(core) {
            continue;
        }
        // Check internal word-bounded alphanumeric/underscore sub-tokens (e.g. `(PCM/48)`, `USB-VAD-Mic`, `401-Room`).
        if core
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .any(is_banned_token)
        {
            continue;
        }
        kept_words.push(word);
    }

    let joined = kept_words.join(" ");
    let joined_lower = joined.to_lowercase();
    let normalized_words = kept_words
        .iter()
        .flat_map(|w| w.split(|c: char| !c.is_alphanumeric() && c != '_'))
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase)
        .collect::<Vec<_>>()
        .join(" ");
    if BANNED_PHRASES_CI
        .iter()
        .any(|phrase| joined_lower.contains(phrase) || normalized_words.contains(phrase))
    {
        return None;
    }
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        return None;
    }
    let truncated: String = trimmed.chars().take(MAX_LABEL_CHARS).collect();
    let final_label = truncated.trim().to_string();
    (!final_label.is_empty()).then_some(final_label)
}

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
    #[error("Windows audio device exclusive mode is not allowed")]
    ExclusiveModeNotAllowed,
    #[error("per-process application audio requires Windows 10 21H2 or Windows 11")]
    UnsupportedWindowsBuild,
    #[error("WASAPI operation failed (HRESULT 0x{0:08X})")]
    Hresult(u32),
}

impl WasapiError {
    /// Returns `true` when this error terminates the underlying capture stream/worker thread.
    pub const fn is_fatal_stream_error(&self) -> bool {
        matches!(
            self,
            Self::AccessDenied
                | Self::DeviceInvalidated
                | Self::AudioServiceStopped
                | Self::ExclusiveModeNotAllowed
                | Self::Hresult(_)
        )
    }

    pub fn from_hresult(hr: u32) -> Self {
        match hr {
            E_ACCESSDENIED => Self::AccessDenied,
            AUDCLNT_E_DEVICE_INVALIDATED => Self::DeviceInvalidated,
            AUDCLNT_E_SERVICE_NOT_RUNNING => Self::AudioServiceStopped,
            AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED => Self::ExclusiveModeNotAllowed,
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
            Self::ExclusiveModeNotAllowed => AudioError::Io(io::Error::new(
                io::ErrorKind::PermissionDenied,
                MSG_WINDOWS_AUDIO_UNAVAILABLE,
            )),
            Self::UnsupportedWindowsBuild => AudioError::Io(io::Error::new(
                io::ErrorKind::Unsupported,
                MSG_WINDOWS_UNSUPPORTED_APP_CAPTURE,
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
    wav_recorder: Option<WavFileRecorder>,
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
            wav_recorder: None,
        }
    }

    /// Attaches or clears an incremental [`WavFileRecorder`] that receives every normalized
    /// 16 kHz mono frame yielded by [`PcmInputPort::poll_frame`], returning any prior recorder.
    pub fn set_wav_recorder(
        &mut self,
        recorder: Option<WavFileRecorder>,
    ) -> Option<WavFileRecorder> {
        std::mem::replace(&mut self.wav_recorder, recorder)
    }

    /// Detaches and returns the active [`WavFileRecorder`], if any, for explicit finalization.
    pub fn take_wav_recorder(&mut self) -> Option<WavFileRecorder> {
        self.wav_recorder.take()
    }

    /// Flushes and syncs any attached [`WavFileRecorder`] (e.g. when pausing capture).
    pub fn flush_wav_recorder(&mut self) {
        if let Some(rec) = self.wav_recorder.as_mut() {
            let _ = rec.flush_and_sync();
        }
    }

    fn record_samples(&mut self, samples: &[f32]) {
        if let Some(rec) = self.wav_recorder.as_mut()
            && rec.append_f32_samples(samples).is_err()
            && let Some(failed) = self.wav_recorder.take()
        {
            let _ = failed.finalize();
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
                    if err.is_fatal_stream_error() {
                        self.active_source = None;
                        self.ring.clear();
                        self.flush_wav_recorder();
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
            self.record_samples(&buffered.samples);
            return Ok(Some(buffered));
        }
        match self.backend.read_raw_frame() {
            Ok(Some(raw)) => {
                let normalized =
                    normalize_to_16khz_mono(&raw.samples, raw.sample_rate_hz, raw.channels)?;
                self.record_samples(&normalized);
                Ok(Some(PcmFrame {
                    samples: normalized,
                    sample_rate_hz: TARGET_SAMPLE_RATE_HZ,
                    channels: 1,
                    timestamp_ms: raw.timestamp_ms,
                }))
            }
            Ok(None) => Ok(None),
            Err(err) => {
                if err.is_fatal_stream_error() {
                    self.active_source = None;
                    self.ring.clear();
                    self.flush_wav_recorder();
                    let _ = self.backend.close();
                }
                Err(err.into_audio_error())
            }
        }
    }

    fn stop(&mut self) -> Result<(), AudioError> {
        self.active_source = None;
        self.ring.clear();
        self.flush_wav_recorder();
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

        // Unknown/exclusive HRESULT maps cleanly without exposing raw hex codes in user-reachable AudioError
        let raw_hr_err = WasapiError::from_hresult(AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED);
        assert_eq!(raw_hr_err, WasapiError::ExclusiveModeNotAllowed);
        assert!(!raw_hr_err.into_audio_error().to_string().contains("0x8889"));

        // ExclusiveModeNotAllowed and unmapped Hresult tear down active_source & close backend
        // in both poll_frame and pump_available_frames so callers never stall on Ok(None) forever.
        port.backend_mut().set_close_error(None);
        port.start(SOURCE_ID_MIC_DEFAULT).expect("start for excl");
        port.backend_mut()
            .set_poll_error(Some(WasapiError::ExclusiveModeNotAllowed));
        assert!(port.poll_frame().is_err());
        assert!(port.active_source().is_none());
        assert!(port.backend().active_target().is_none());
        assert!(matches!(port.poll_frame(), Err(AudioError::NotCapturing)));

        port.start(SOURCE_ID_MIC_DEFAULT).expect("start for hres");
        port.backend_mut()
            .set_poll_error(Some(WasapiError::Hresult(0x8889_0099)));
        assert!(port.pump_available_frames().is_err());
        assert!(port.active_source().is_none());
        assert!(port.backend().active_target().is_none());
    }

    #[test]
    fn decodes_float32_pcm16_pcm24_and_pcm32_formats_and_sanitizes_labels() {
        // IEEE Float32 with NaN/Inf/out-of-range
        let mut f32_bytes = Vec::new();
        for v in [0.5_f32, -0.5, f32::NAN, f32::INFINITY, 2.5, -2.5] {
            f32_bytes.extend_from_slice(&v.to_le_bytes());
        }
        let decoded_f32 =
            decode_pcm_bytes_to_f32(&f32_bytes, WasapiSampleFormat::Float32, 2).expect("f32");
        assert_eq!(decoded_f32, vec![0.5, -0.5, 0.0, 0.0, 1.0, -1.0]);

        // PCM16
        let mut p16_bytes = Vec::new();
        for v in [0_i16, i16::MAX, i16::MIN, 16_384] {
            p16_bytes.extend_from_slice(&v.to_le_bytes());
        }
        let decoded_p16 =
            decode_pcm_bytes_to_f32(&p16_bytes, WasapiSampleFormat::Pcm16, 2).expect("pcm16");
        assert!((decoded_p16[0] - 0.0).abs() < 1e-6);
        assert!((decoded_p16[1] - (32767.0 / 32768.0)).abs() < 1e-5);
        assert!((decoded_p16[2] - (-1.0)).abs() < 1e-6);
        assert!((decoded_p16[3] - 0.5).abs() < 1e-5);

        // Packed 24-bit little-endian signed PCM
        let mut p24_bytes = Vec::new();
        p24_bytes.extend_from_slice(&[0x00, 0x00, 0x40]); // +0.5 (0x400000 / 0x800000)
        p24_bytes.extend_from_slice(&[0x00, 0x00, 0x80]); // -1.0 (-0x800000 / 0x800000)
        let decoded_p24 =
            decode_pcm_bytes_to_f32(&p24_bytes, WasapiSampleFormat::Pcm24Packed, 1).expect("pcm24");
        assert!((decoded_p24[0] - 0.5).abs() < 1e-6);
        assert!((decoded_p24[1] - (-1.0)).abs() < 1e-6);

        // PCM32 (and 24-in-32 MSB-justified)
        let mut p32_bytes = Vec::new();
        p32_bytes.extend_from_slice(&(1_073_741_824_i32).to_le_bytes()); // +0.5
        p32_bytes.extend_from_slice(&i32::MIN.to_le_bytes()); // -1.0
        let decoded_p32 =
            decode_pcm_bytes_to_f32(&p32_bytes, WasapiSampleFormat::Pcm32, 2).expect("pcm32");
        assert!((decoded_p32[0] - 0.5).abs() < 1e-6);
        assert!((decoded_p32[1] - (-1.0)).abs() < 1e-6);

        // Unaligned byte buffer and zero channel rejected
        assert!(decode_pcm_bytes_to_f32(&[0, 1, 2], WasapiSampleFormat::Pcm16, 1).is_err());
        assert!(decode_pcm_bytes_to_f32(&[0, 1], WasapiSampleFormat::Pcm16, 0).is_err());

        // Device label sanitization
        assert_eq!(
            sanitize_device_label("  Microphone (Realtek Audio)  "),
            Some("Microphone (Realtek Audio)".to_string())
        );
        assert_eq!(
            sanitize_device_label("USB Mic 🎙️ PCM 48 kHz"),
            Some("USB Mic 48".to_string())
        );
        assert_eq!(
            sanitize_device_label("USB Mic (PCM/Opus)"),
            Some("USB Mic".to_string())
        );
        assert_eq!(
            sanitize_device_label("USB Mic (PCM/48)"),
            Some("USB Mic".to_string())
        );
        assert_eq!(
            sanitize_device_label("Headset (Opus-Codec)"),
            Some("Headset".to_string())
        );
        assert_eq!(sanitize_device_label("USB-VAD-Mic"), None);
        assert_eq!(sanitize_device_label("401-Room"), None);
        assert_eq!(
            sanitize_device_label("Microphone ForegroundService Device"),
            Some("Microphone Device".to_string())
        );
        assert_eq!(sanitize_device_label("Mic (API/Key)"), None);
        assert_eq!(
            sanitize_device_label("\u{202E}spoofed\u{200B}\u{2066}\u{FEFF}\u{E0001}\u{061C}"),
            Some("spoofed".to_string())
        );
        assert_eq!(
            sanitize_device_label("CABLE Output (VB-Audio Virtual Cable)"),
            None
        );
        assert_eq!(sanitize_device_label("Stereo Mix (Realtek)"), None);
        assert_eq!(sanitize_device_label("   \t\r\n  "), None);
    }

    #[test]
    fn attached_wav_recorder_persists_normalized_polled_frames_and_flushes_on_stop() {
        let dir =
            std::env::temp_dir().join(format!("keyleaf_wasapi_wav_hook_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp audio dir");

        let mut backend = MockWasapiBackend::new(Vec::new());
        // Two 48 kHz stereo frames (960 stereo frames = 320 mono 16 kHz samples each)
        backend.push_raw_frame(PcmFrame {
            samples: vec![0.25; 960 * 2],
            sample_rate_hz: 48_000,
            channels: 2,
            timestamp_ms: 20,
        });
        backend.push_raw_frame(PcmFrame {
            samples: vec![-0.25; 960 * 2],
            sample_rate_hz: 48_000,
            channels: 2,
            timestamp_ms: 40,
        });

        let mut port = WindowsWasapiPort::new(backend);
        let recorder = WavFileRecorder::create(&dir, "lecture_live.wav").expect("create wav");
        assert!(port.set_wav_recorder(Some(recorder)).is_none());
        port.start(SOURCE_ID_MIC_DEFAULT).expect("start mic");

        // Pump first two frames into ring buffer, then push a third frame directly on the backend
        // so both the buffered ring path and direct backend poll path are verified.
        assert_eq!(port.pump_available_frames().expect("pump"), 2);
        port.backend_mut().push_raw_frame(PcmFrame {
            samples: vec![0.125; 960 * 2],
            sample_rate_hz: 48_000,
            channels: 2,
            timestamp_ms: 60,
        });
        assert!(port.poll_frame().expect("poll 1 (ring)").is_some());
        port.flush_wav_recorder();
        assert!(port.poll_frame().expect("poll 2 (ring)").is_some());
        assert!(port.poll_frame().expect("poll 3 (direct)").is_some());
        port.stop().expect("stop");

        let summary = port
            .take_wav_recorder()
            .expect("recorder still attached until explicitly taken")
            .finalize()
            .expect("finalize wav");
        assert_eq!(summary.sample_count, 960);
        assert_eq!(summary.data_bytes, 1_920);
        assert_eq!(summary.total_bytes, 1_964);

        let bytes = std::fs::read(&summary.path).expect("read wav");
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
