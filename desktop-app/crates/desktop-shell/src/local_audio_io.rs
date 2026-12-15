//! Crash-safe local WAV recording and authenticated loopback HTTP Range server.
//!
//! Security invariants:
//! - Pure safe Rust (zero `unsafe` code).
//! - Strict filename allowlist (`[A-Za-z0-9._-]`, rejecting `..`, slashes, `%`, NUL, control
//!   characters, leading dots, and Windows reserved device names).
//! - Strict canonical directory containment rejecting symlinks, NTFS reparse points/junctions,
//!   and non-regular files.
//! - `LoopbackAudioServer` binds strictly to `127.0.0.1:0`, authenticates every request with a
//!   256-bit OS CSPRNG token (`getrandom`) compared in constant time, verifies the `Host` header,
//!   streams files in bounded 64 KiB chunks (never loading full audio into RAM), caps served files
//!   at 256 MiB, bounds concurrent connections to 8, sets `X-Content-Type-Options: nosniff` and
//!   `Cache-Control: no-store`, and emits zero CORS headers.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use thiserror::Error;
use zeroize::Zeroizing;

/// Canonical recording sample rate written by [`WavFileRecorder`].
pub const WAV_SAMPLE_RATE_HZ: u32 = 16_000;
/// Canonical recording channel count written by [`WavFileRecorder`] (mono).
pub const WAV_CHANNELS: u16 = 1;
/// Canonical recording bit depth written by [`WavFileRecorder`] (signed PCM16).
pub const WAV_BITS_PER_SAMPLE: u16 = 16;
/// Standard PCM RIFF WAVE header length in bytes.
pub const WAV_HEADER_BYTES: usize = 44;
/// Byte rate for 16 kHz mono PCM16 audio (`32_000` bytes/sec).
pub const WAV_BYTE_RATE: u32 =
    WAV_SAMPLE_RATE_HZ * (WAV_CHANNELS as u32) * ((WAV_BITS_PER_SAMPLE / 8) as u32);
/// Periodic crash-safety flush/sync interval in audio bytes (~1.0 second).
pub const WAV_SYNC_INTERVAL_BYTES: usize = WAV_BYTE_RATE as usize;
/// Periodic crash-safety flush/sync wall-clock interval (~1.0 second).
pub const WAV_SYNC_INTERVAL: Duration = Duration::from_secs(1);

/// Maximum file size served by [`LoopbackAudioServer`] (`256 MiB`).
pub const MAX_SERVED_AUDIO_BYTES: u64 = 256 * 1024 * 1024;
/// Maximum raw PCM payload size written by [`WavFileRecorder`] (`256 MiB - 44`).
pub const MAX_WAV_DATA_BYTES: u32 = (MAX_SERVED_AUDIO_BYTES as u32) - (WAV_HEADER_BYTES as u32);
/// Maximum safe audio filename length in ASCII bytes.
pub const MAX_AUDIO_FILENAME_LEN: usize = 128;
/// Raw CSPRNG auth token size in bytes (`256` bits).
pub const AUTH_TOKEN_BYTES: usize = 32;
/// Lowercase hex-encoded auth token length (`64` ASCII hex characters).
pub const AUTH_TOKEN_HEX_LEN: usize = AUTH_TOKEN_BYTES * 2;
/// Maximum simultaneous TCP client connections handled by [`LoopbackAudioServer`].
pub const MAX_CONCURRENT_CONNECTIONS: usize = 8;
/// Maximum HTTP request header block size accepted by [`LoopbackAudioServer`] (`8 KiB`).
pub const MAX_REQUEST_HEADER_BYTES: usize = 8 * 1024;
/// Streaming read/write buffer size (`64 KiB`).
pub const STREAM_BUFFER_BYTES: usize = 64 * 1024;
/// Total allowed time to receive request headers from a client.
pub const SOCKET_READ_TIMEOUT: Duration = Duration::from_secs(5);
/// Per-write socket timeout when streaming responses.
pub const SOCKET_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// Short socket poll slice so server shutdown completes quickly even with idle connections.
const SOCKET_POLL_SLICE: Duration = Duration::from_millis(200);

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bitmask (covers symlinks, NTFS junctions, mount points).
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Reserved Windows DOS device names rejected as filename stems on all platforms for parity.
const WINDOWS_RESERVED_STEMS: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub const MSG_AUDIO_STORAGE_UNAVAILABLE: &str =
    "Could not save or open the local audio recording folder.";
pub const MSG_AUDIO_FILE_LIMIT_REACHED: &str =
    "This recording has reached the maximum local audio file size.";

#[derive(Debug, Error)]
pub enum AudioIoError {
    #[error("invalid audio filename")]
    InvalidFilename,
    #[error("audio path is a symlink or escapes the audio directory")]
    PathContainmentViolation,
    #[error("audio directory is missing or not a directory")]
    InvalidAudioDirectory,
    #[error("recording exceeds maximum WAV payload size ({max_bytes} bytes)")]
    MaxSizeExceeded { max_bytes: u32 },
    #[error("OS random generator failed")]
    RngFailure,
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
}

impl AudioIoError {
    pub fn user_message(&self) -> &'static str {
        match self {
            Self::MaxSizeExceeded { .. } => MSG_AUDIO_FILE_LIMIT_REACHED,
            _ => MSG_AUDIO_STORAGE_UNAVAILABLE,
        }
    }
}

/// Checks whether filesystem metadata represents a symlink or Windows reparse point/junction.
pub(crate) fn is_symlink_or_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Validates and canonicalizes an existing audio directory, rejecting symlinks and non-directories.
pub(crate) fn validate_and_canonicalize_dir(dir: &Path) -> Result<PathBuf, AudioIoError> {
    let meta = fs::symlink_metadata(dir).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            AudioIoError::InvalidAudioDirectory
        } else {
            AudioIoError::Io(err)
        }
    })?;
    if is_symlink_or_reparse_point(&meta) {
        return Err(AudioIoError::PathContainmentViolation);
    }
    if !meta.file_type().is_dir() {
        return Err(AudioIoError::InvalidAudioDirectory);
    }
    let canonical = fs::canonicalize(dir)?;
    let canon_meta = fs::symlink_metadata(&canonical)?;
    if is_symlink_or_reparse_point(&canon_meta) || !canon_meta.file_type().is_dir() {
        return Err(AudioIoError::PathContainmentViolation);
    }
    Ok(canonical)
}

/// Strictly validates a flat audio filename (`[A-Za-z0-9._-]`) with an allowed lowercase extension.
///
/// Rejects empty strings, lengths > 128, path separators, `..`, `%`, `:`, NUL/control characters,
/// leading or trailing dots, whitespace, and Windows reserved device names.
pub fn validate_safe_audio_filename(name: &str, allowed_exts: &[&str]) -> Result<(), AudioIoError> {
    if name.is_empty()
        || name.len() > MAX_AUDIO_FILENAME_LEN
        || name.starts_with('.')
        || name.ends_with('.')
        || name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(AudioIoError::InvalidFilename);
    }

    let Some((stem, ext)) = name.rsplit_once('.') else {
        return Err(AudioIoError::InvalidFilename);
    };
    if stem.is_empty() || ext.is_empty() {
        return Err(AudioIoError::InvalidFilename);
    }
    let ext_lower = ext.to_ascii_lowercase();
    if ext != ext_lower || !allowed_exts.contains(&ext_lower.as_str()) {
        return Err(AudioIoError::InvalidFilename);
    }

    // Reject Windows reserved device names even when followed by additional extensions (e.g. `CON.a.wav`).
    let first_stem_part = stem.split('.').next().unwrap_or(stem);
    if WINDOWS_RESERVED_STEMS
        .iter()
        .any(|reserved| first_stem_part.eq_ignore_ascii_case(reserved))
    {
        return Err(AudioIoError::InvalidFilename);
    }

    Ok(())
}

/// Constant-time equality comparison for ASCII/byte tokens.
///
/// Uses `std::hint::black_box` to prevent the compiler from short-circuiting on mismatched bytes.
pub fn constant_time_eq(expected: &[u8], provided: &[u8]) -> bool {
    let mut diff = u8::from(expected.len() != provided.len());
    for (idx, &exp) in expected.iter().enumerate() {
        let got = provided.get(idx).copied().unwrap_or(0);
        diff |= exp ^ got;
    }
    std::hint::black_box(diff) == 0
}

fn generate_hex_token_256() -> Result<Zeroizing<String>, AudioIoError> {
    let mut raw = Zeroizing::new([0u8; AUTH_TOKEN_BYTES]);
    getrandom::fill(raw.as_mut()).map_err(|_| AudioIoError::RngFailure)?;
    let mut hex = String::with_capacity(AUTH_TOKEN_HEX_LEN);
    const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";
    for &byte in raw.iter() {
        hex.push(HEX_DIGITS[(byte >> 4) as usize] as char);
        hex.push(HEX_DIGITS[(byte & 0x0f) as usize] as char);
    }
    Ok(Zeroizing::new(hex))
}

fn build_wav_header(data_bytes: u32) -> [u8; WAV_HEADER_BYTES] {
    let riff_size = data_bytes.saturating_add(36);
    let block_align: u16 = WAV_CHANNELS * (WAV_BITS_PER_SAMPLE / 8);
    let mut header = [0u8; WAV_HEADER_BYTES];
    header[0..4].copy_from_slice(b"RIFF");
    header[4..8].copy_from_slice(&riff_size.to_le_bytes());
    header[8..12].copy_from_slice(b"WAVE");
    header[12..16].copy_from_slice(b"fmt ");
    header[16..20].copy_from_slice(&16u32.to_le_bytes()); // PCM subchunk size
    header[20..22].copy_from_slice(&1u16.to_le_bytes()); // AudioFormat = 1 (PCM)
    header[22..24].copy_from_slice(&WAV_CHANNELS.to_le_bytes());
    header[24..28].copy_from_slice(&WAV_SAMPLE_RATE_HZ.to_le_bytes());
    header[28..32].copy_from_slice(&WAV_BYTE_RATE.to_le_bytes());
    header[32..34].copy_from_slice(&block_align.to_le_bytes());
    header[34..36].copy_from_slice(&WAV_BITS_PER_SAMPLE.to_le_bytes());
    header[36..40].copy_from_slice(b"data");
    header[40..44].copy_from_slice(&data_bytes.to_le_bytes());
    header
}

fn validate_wav_header(header: &[u8; WAV_HEADER_BYTES]) -> Result<(u32, u32), AudioIoError> {
    let expected_block_align: u16 = WAV_CHANNELS * (WAV_BITS_PER_SAMPLE / 8);
    let valid = &header[0..4] == b"RIFF"
        && &header[8..12] == b"WAVE"
        && &header[12..16] == b"fmt "
        && u32::from_le_bytes([header[16], header[17], header[18], header[19]]) == 16
        && u16::from_le_bytes([header[20], header[21]]) == 1
        && u16::from_le_bytes([header[22], header[23]]) == WAV_CHANNELS
        && u32::from_le_bytes([header[24], header[25], header[26], header[27]])
            == WAV_SAMPLE_RATE_HZ
        && u32::from_le_bytes([header[28], header[29], header[30], header[31]]) == WAV_BYTE_RATE
        && u16::from_le_bytes([header[32], header[33]]) == expected_block_align
        && u16::from_le_bytes([header[34], header[35]]) == WAV_BITS_PER_SAMPLE
        && &header[36..40] == b"data";

    if !valid {
        return Err(AudioIoError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            "existing file is not a valid 16 kHz mono PCM16 WAV",
        )));
    }

    let header_riff_size = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
    let header_data_bytes = u32::from_le_bytes([header[40], header[41], header[42], header[43]]);
    Ok((header_riff_size, header_data_bytes))
}

#[cfg(unix)]
fn is_single_link_matching_inode(opened: (u64, u64, u64), post_dev_ino: (u64, u64)) -> bool {
    let (nlink, opened_dev, opened_ino) = opened;
    nlink == 1 && (opened_dev, opened_ino) == post_dev_ino
}

fn open_file_nofollow(path: &Path, create_new: bool, write: bool) -> Result<File, AudioIoError> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    if write {
        opts.write(true);
    }
    if create_new {
        opts.create_new(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        if create_new {
            opts.mode(0o600);
        }
        if let Some(flags) = unix_nofollow_flag() {
            opts.custom_flags(flags);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // `FILE_FLAG_OPEN_REPARSE_POINT` (0x0020_0000): opens any symlink/reparse point itself
        // instead of following it so post-open metadata verification rejects TOCTOU swaps.
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    opts.open(path).map_err(AudioIoError::Io)
}

fn verify_contained_regular_file(
    canonical_dir: &Path,
    candidate: &Path,
    file: &File,
) -> Result<(PathBuf, fs::Metadata), AudioIoError> {
    let opened_meta = file.metadata()?;
    if is_symlink_or_reparse_point(&opened_meta) || !opened_meta.file_type().is_file() {
        return Err(AudioIoError::PathContainmentViolation);
    }

    let post_meta = fs::symlink_metadata(candidate)?;
    if is_symlink_or_reparse_point(&post_meta) || !post_meta.file_type().is_file() {
        return Err(AudioIoError::PathContainmentViolation);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !is_single_link_matching_inode(
            (opened_meta.nlink(), opened_meta.dev(), opened_meta.ino()),
            (post_meta.dev(), post_meta.ino()),
        ) {
            return Err(AudioIoError::PathContainmentViolation);
        }
    }

    let canonical_file = fs::canonicalize(candidate)?;
    if canonical_file.parent() != Some(canonical_dir) || !canonical_file.starts_with(canonical_dir)
    {
        return Err(AudioIoError::PathContainmentViolation);
    }

    Ok((canonical_file, opened_meta))
}

fn write_wav_header_sizes(file: &mut File, data_bytes: u32) -> Result<(), AudioIoError> {
    let riff_size = data_bytes
        .checked_add(36)
        .ok_or(AudioIoError::MaxSizeExceeded {
            max_bytes: MAX_WAV_DATA_BYTES,
        })?;
    let end_pos = (WAV_HEADER_BYTES as u64) + u64::from(data_bytes);
    let write_result: io::Result<()> = (|| {
        file.seek(SeekFrom::Start(4))?;
        file.write_all(&riff_size.to_le_bytes())?;
        file.seek(SeekFrom::Start(40))?;
        file.write_all(&data_bytes.to_le_bytes())?;
        file.seek(SeekFrom::Start(end_pos))?;
        file.flush()?;
        file.sync_data()
    })();
    if let Err(err) = write_result {
        let _ = file.seek(SeekFrom::Start(end_pos));
        return Err(AudioIoError::Io(err));
    }
    Ok(())
}

fn recover_existing_wav_header(file: &mut File, max_data_bytes: u32) -> Result<u32, AudioIoError> {
    let file_len = file.metadata()?.len();
    if file_len < WAV_HEADER_BYTES as u64 {
        return Err(AudioIoError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            "existing WAV file is shorter than 44-byte header",
        )));
    }

    file.seek(SeekFrom::Start(0))?;
    let mut header = [0u8; WAV_HEADER_BYTES];
    file.read_exact(&mut header)?;
    let (header_riff_size, header_data_bytes) = validate_wav_header(&header)?;
    if header_data_bytes.checked_add(36) != Some(header_riff_size) {
        return Err(AudioIoError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            "existing WAV contains non-canonical RIFF chunks",
        )));
    }

    let raw_payload_u64 = file_len - (WAV_HEADER_BYTES as u64);
    let aligned_payload_u64 = raw_payload_u64 & !1;
    if aligned_payload_u64 > u64::from(max_data_bytes) {
        return Err(AudioIoError::MaxSizeExceeded {
            max_bytes: max_data_bytes,
        });
    }

    let recovered_data_bytes = aligned_payload_u64 as u32;
    let expected_riff_size =
        recovered_data_bytes
            .checked_add(36)
            .ok_or(AudioIoError::MaxSizeExceeded {
                max_bytes: max_data_bytes,
            })?;
    let end_pos = (WAV_HEADER_BYTES as u64) + u64::from(recovered_data_bytes);

    let needs_truncate = raw_payload_u64 != aligned_payload_u64;
    let needs_header_update =
        header_data_bytes != recovered_data_bytes || header_riff_size != expected_riff_size;

    if needs_truncate {
        file.set_len(end_pos)?;
    }
    if needs_truncate || needs_header_update {
        write_wav_header_sizes(file, recovered_data_bytes)?;
    } else {
        file.seek(SeekFrom::Start(end_pos))?;
    }

    Ok(recovered_data_bytes)
}

fn f32_to_pcm16(sample: f32) -> i16 {
    if !sample.is_finite() {
        return 0;
    }
    let clamped = sample.clamp(-1.0, 1.0);
    if clamped <= -1.0 {
        i16::MIN
    } else {
        (clamped * f32::from(i16::MAX)).round() as i16
    }
}

/// Summary returned when [`WavFileRecorder::finalize`] completes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WavRecordingSummary {
    pub path: PathBuf,
    pub filename: String,
    pub data_bytes: u32,
    pub total_bytes: u64,
    pub sample_count: u64,
    pub duration_ms: u64,
}

/// Crash-safe incremental 16 kHz mono PCM16 `.wav` file recorder.
///
/// Updates RIFF/data sizes and invokes `File::sync_data()` approximately every 1.0 second
/// (every 32,000 audio bytes or 1 second elapsed) and on `finalize()` / `Drop` so sudden
/// crashes leave behind a playable RFC-valid WAV file.
pub struct WavFileRecorder {
    file: File,
    path: PathBuf,
    filename: String,
    data_bytes: u32,
    max_data_bytes: u32,
    unsynced_bytes: usize,
    last_sync: Instant,
    sync_count: u64,
    finalized: bool,
    scratch: Vec<u8>,
}

impl fmt::Debug for WavFileRecorder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WavFileRecorder")
            .field("filename", &self.filename)
            .field("data_bytes", &self.data_bytes)
            .field("max_data_bytes", &self.max_data_bytes)
            .field("sync_count", &self.sync_count)
            .field("finalized", &self.finalized)
            .finish()
    }
}

impl WavFileRecorder {
    /// Creates a brand-new `.wav` file inside canonical `audio_dir` (`create_new`, rejecting symlinks).
    pub fn create(audio_dir: &Path, filename: &str) -> Result<Self, AudioIoError> {
        Self::create_with_max_data_bytes(audio_dir, filename, MAX_WAV_DATA_BYTES)
    }

    /// Recovers and returns the duration in milliseconds of an existing canonical 16 kHz mono
    /// PCM16 `.wav` file without creating a new file when none exists yet.
    ///
    /// Repairs unsynced RIFF headers or odd trailing bytes from crash-interrupted writes so the
    /// finalized file remains playable even when finished directly from Idle.
    pub fn recover_existing_duration_ms(
        audio_dir: &Path,
        filename: &str,
    ) -> Result<Option<u64>, AudioIoError> {
        Self::recover_existing_duration_ms_with_max_data_bytes(
            audio_dir,
            filename,
            MAX_WAV_DATA_BYTES,
        )
    }

    pub fn recover_existing_duration_ms_with_max_data_bytes(
        audio_dir: &Path,
        filename: &str,
        max_data_bytes: u32,
    ) -> Result<Option<u64>, AudioIoError> {
        validate_safe_audio_filename(filename, &["wav"])?;
        let canonical_dir = validate_and_canonicalize_dir(audio_dir)?;
        let candidate = canonical_dir.join(filename);
        let effective_max = max_data_bytes.min(MAX_WAV_DATA_BYTES);

        let existing_meta = match fs::symlink_metadata(&candidate) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(AudioIoError::Io(err)),
        };

        if is_symlink_or_reparse_point(&existing_meta) || !existing_meta.file_type().is_file() {
            return Err(AudioIoError::PathContainmentViolation);
        }

        let mut file = open_file_nofollow(&candidate, false, true)?;
        let _ = verify_contained_regular_file(&canonical_dir, &candidate, &file)?;
        let recovered_data_bytes = recover_existing_wav_header(&mut file, effective_max)?;
        let samples = u64::from(recovered_data_bytes) / 2;
        Ok(Some((samples * 1_000) / u64::from(WAV_SAMPLE_RATE_HZ)))
    }

    /// Opens an existing canonical 16 kHz mono PCM16 `.wav` file in crash-safe append mode,
    /// or creates a brand-new `.wav` file when it does not exist yet.
    pub fn open_or_create(audio_dir: &Path, filename: &str) -> Result<Self, AudioIoError> {
        Self::open_or_create_with_max_data_bytes(audio_dir, filename, MAX_WAV_DATA_BYTES)
    }

    fn from_opened_file(
        file: File,
        path: PathBuf,
        filename: &str,
        data_bytes: u32,
        max_data_bytes: u32,
        sync_count: u64,
    ) -> Self {
        Self {
            file,
            path,
            filename: filename.to_string(),
            data_bytes,
            max_data_bytes,
            unsynced_bytes: 0,
            last_sync: Instant::now(),
            sync_count,
            finalized: false,
            scratch: Vec::new(),
        }
    }

    /// Opens an existing `.wav` file in crash-safe append mode (recovering unsynced headers and
    /// any odd trailing byte from torn writes) or creates a new `.wav` file, enforcing a combined
    /// payload ceiling (`<= MAX_WAV_DATA_BYTES`).
    pub fn open_or_create_with_max_data_bytes(
        audio_dir: &Path,
        filename: &str,
        max_data_bytes: u32,
    ) -> Result<Self, AudioIoError> {
        validate_safe_audio_filename(filename, &["wav"])?;
        let canonical_dir = validate_and_canonicalize_dir(audio_dir)?;
        let candidate = canonical_dir.join(filename);
        let effective_max = max_data_bytes.min(MAX_WAV_DATA_BYTES);

        let existing_meta = match fs::symlink_metadata(&candidate) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Self::create_with_max_data_bytes(audio_dir, filename, max_data_bytes);
            }
            Err(err) => return Err(AudioIoError::Io(err)),
        };

        if is_symlink_or_reparse_point(&existing_meta) || !existing_meta.file_type().is_file() {
            return Err(AudioIoError::PathContainmentViolation);
        }

        let mut file = open_file_nofollow(&candidate, false, true)?;
        let (canonical_file, _) = verify_contained_regular_file(&canonical_dir, &candidate, &file)?;
        let recovered_data_bytes = recover_existing_wav_header(&mut file, effective_max)?;

        Ok(Self::from_opened_file(
            file,
            canonical_file,
            filename,
            recovered_data_bytes,
            effective_max,
            0,
        ))
    }

    /// Creates a brand-new `.wav` file with a custom payload ceiling (`<= MAX_WAV_DATA_BYTES`).
    pub fn create_with_max_data_bytes(
        audio_dir: &Path,
        filename: &str,
        max_data_bytes: u32,
    ) -> Result<Self, AudioIoError> {
        validate_safe_audio_filename(filename, &["wav"])?;
        let canonical_dir = validate_and_canonicalize_dir(audio_dir)?;
        let candidate = canonical_dir.join(filename);

        if let Ok(existing_meta) = fs::symlink_metadata(&candidate) {
            if is_symlink_or_reparse_point(&existing_meta) {
                return Err(AudioIoError::PathContainmentViolation);
            }
            return Err(AudioIoError::Io(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "audio recording file already exists",
            )));
        }

        let mut file = open_file_nofollow(&candidate, true, true)?;
        let (canonical_file, _) = verify_contained_regular_file(&canonical_dir, &candidate, &file)?;

        let header = build_wav_header(0);
        file.write_all(&header)?;
        file.flush()?;
        file.sync_data()?;

        Ok(Self::from_opened_file(
            file,
            canonical_file,
            filename,
            0,
            max_data_bytes.min(MAX_WAV_DATA_BYTES),
            1,
        ))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn filename(&self) -> &str {
        &self.filename
    }

    pub fn data_bytes(&self) -> u32 {
        self.data_bytes
    }

    pub fn sync_count(&self) -> u64 {
        self.sync_count
    }

    pub fn duration_ms(&self) -> u64 {
        let samples = u64::from(self.data_bytes) / 2;
        (samples * 1_000) / u64::from(WAV_SAMPLE_RATE_HZ)
    }

    /// Appends normalized 16 kHz mono `f32` samples (clamping to `[-1.0, 1.0]`, replacing non-finite with `0`).
    pub fn append_f32_samples(&mut self, samples: &[f32]) -> Result<(), AudioIoError> {
        if samples.is_empty() {
            return Ok(());
        }
        let byte_len = samples
            .len()
            .checked_mul(2)
            .ok_or(AudioIoError::MaxSizeExceeded {
                max_bytes: self.max_data_bytes,
            })?;
        self.ensure_capacity(byte_len)?;

        self.scratch.clear();
        self.scratch.reserve(byte_len);
        for &s in samples {
            self.scratch
                .extend_from_slice(&f32_to_pcm16(s).to_le_bytes());
        }
        self.write_scratch_bytes()
    }

    /// Appends signed little-endian PCM16 samples directly.
    pub fn append_pcm16_samples(&mut self, samples: &[i16]) -> Result<(), AudioIoError> {
        if samples.is_empty() {
            return Ok(());
        }
        let byte_len = samples
            .len()
            .checked_mul(2)
            .ok_or(AudioIoError::MaxSizeExceeded {
                max_bytes: self.max_data_bytes,
            })?;
        self.ensure_capacity(byte_len)?;

        self.scratch.clear();
        self.scratch.reserve(byte_len);
        for &s in samples {
            self.scratch.extend_from_slice(&s.to_le_bytes());
        }
        self.write_scratch_bytes()
    }

    fn ensure_capacity(&self, additional_bytes: usize) -> Result<(), AudioIoError> {
        let add_u32 =
            u32::try_from(additional_bytes).map_err(|_| AudioIoError::MaxSizeExceeded {
                max_bytes: self.max_data_bytes,
            })?;
        let next = self
            .data_bytes
            .checked_add(add_u32)
            .ok_or(AudioIoError::MaxSizeExceeded {
                max_bytes: self.max_data_bytes,
            })?;
        if next > self.max_data_bytes || next.checked_add(36).is_none() {
            return Err(AudioIoError::MaxSizeExceeded {
                max_bytes: self.max_data_bytes,
            });
        }
        Ok(())
    }

    fn write_scratch_bytes(&mut self) -> Result<(), AudioIoError> {
        let written = self.scratch.len();
        if let Err(err) = self.file.write_all(&self.scratch) {
            // Roll back any partial write so the WAV file length stays consistent with `data_bytes`.
            let valid_len = (WAV_HEADER_BYTES as u64) + u64::from(self.data_bytes);
            let _ = self.file.set_len(valid_len);
            let _ = self.file.seek(SeekFrom::Start(valid_len));
            return Err(AudioIoError::Io(err));
        }

        self.data_bytes += written as u32;
        self.unsynced_bytes = self.unsynced_bytes.saturating_add(written);
        if self.unsynced_bytes >= WAV_SYNC_INTERVAL_BYTES
            || self.last_sync.elapsed() >= WAV_SYNC_INTERVAL
        {
            self.flush_and_sync()?;
        }
        Ok(())
    }

    /// Updates RIFF/data lengths in the WAV header and calls `File::sync_data()`.
    /// Restores the write cursor to the end of valid audio data even on partial I/O failure.
    pub fn flush_and_sync(&mut self) -> Result<(), AudioIoError> {
        if self.data_bytes.checked_add(36).is_none() {
            return Err(AudioIoError::MaxSizeExceeded {
                max_bytes: self.max_data_bytes,
            });
        }
        write_wav_header_sizes(&mut self.file, self.data_bytes)?;
        self.unsynced_bytes = 0;
        self.last_sync = Instant::now();
        self.sync_count = self.sync_count.saturating_add(1);
        Ok(())
    }

    /// Flushes the final WAV header, syncs to disk, and returns recording metadata.
    pub fn finalize(mut self) -> Result<WavRecordingSummary, AudioIoError> {
        self.flush_and_sync()?;
        self.finalized = true;
        let sample_count = u64::from(self.data_bytes) / 2;
        Ok(WavRecordingSummary {
            path: self.path.clone(),
            filename: self.filename.clone(),
            data_bytes: self.data_bytes,
            total_bytes: (WAV_HEADER_BYTES as u64) + u64::from(self.data_bytes),
            sample_count,
            duration_ms: self.duration_ms(),
        })
    }
}

impl Drop for WavFileRecorder {
    fn drop(&mut self) {
        if !self.finalized && self.unsynced_bytes > 0 {
            let _ = self.flush_and_sync();
        }
    }
}

/// Error returned when an RFC 9110 `Range` header cannot be satisfied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RangeParseError {
    Unsatisfiable,
}

/// Parses a single RFC 9110 `bytes=` byte-range specifier against `file_len`.
///
/// Supports `bytes=start-end`, `bytes=start-`, and `bytes=-suffix`. Multi-range specs,
/// non-ASCII-digit characters, signs (`+`), integer overflows, inverted ranges, zero-length
/// suffixes, and any range against a 0-byte file return `Err(RangeParseError::Unsatisfiable)`.
pub fn parse_byte_range(raw_header: &str, file_len: u64) -> Result<(u64, u64), RangeParseError> {
    if file_len == 0 {
        return Err(RangeParseError::Unsatisfiable);
    }
    let trimmed = raw_header.trim();
    if trimmed.len() < 7 || !trimmed[..6].eq_ignore_ascii_case("bytes=") {
        return Err(RangeParseError::Unsatisfiable);
    }
    let spec = trimmed[6..].trim();
    if spec.is_empty() || spec.contains(',') {
        return Err(RangeParseError::Unsatisfiable);
    }
    let (start_str, end_str) = spec.split_once('-').ok_or(RangeParseError::Unsatisfiable)?;

    if start_str.is_empty() {
        // Suffix byte range: `bytes=-N`
        let suffix = parse_strict_u64(end_str)?;
        if suffix == 0 {
            return Err(RangeParseError::Unsatisfiable);
        }
        let start = file_len.saturating_sub(suffix);
        return Ok((start, file_len - 1));
    }

    let start = parse_strict_u64(start_str)?;
    if start >= file_len {
        return Err(RangeParseError::Unsatisfiable);
    }

    if end_str.is_empty() {
        // Open-ended byte range: `bytes=N-`
        return Ok((start, file_len - 1));
    }

    let end = parse_strict_u64(end_str)?;
    if start > end {
        return Err(RangeParseError::Unsatisfiable);
    }
    let inclusive_end = end.min(file_len - 1);
    Ok((start, inclusive_end))
}

fn parse_strict_u64(raw: &str) -> Result<u64, RangeParseError> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(RangeParseError::Unsatisfiable);
    }
    raw.parse::<u64>()
        .map_err(|_| RangeParseError::Unsatisfiable)
}

struct ServerShared {
    canonical_audio_dir: PathBuf,
    token_hex: Zeroizing<String>,
    bind_port: u16,
    max_connections: usize,
    max_file_bytes: u64,
    active_connections: AtomicUsize,
    shutdown: AtomicBool,
}

struct ConnectionSlotGuard {
    shared: Arc<ServerShared>,
}

impl Drop for ConnectionSlotGuard {
    fn drop(&mut self) {
        self.shared
            .active_connections
            .fetch_sub(1, Ordering::AcqRel);
    }
}

/// Authenticated ephemeral loopback (`127.0.0.1:0`) HTTP/1.1 Range server for `.wav` / `.ogg` playback.
pub struct LoopbackAudioServer {
    addr: SocketAddr,
    shared: Arc<ServerShared>,
    accept_thread: Option<JoinHandle<()>>,
}

impl fmt::Debug for LoopbackAudioServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoopbackAudioServer")
            .field("addr", &self.addr)
            .field("token", &"[REDACTED]")
            .field("max_connections", &self.shared.max_connections)
            .field(
                "active_connections",
                &self.shared.active_connections.load(Ordering::Acquire),
            )
            .finish()
    }
}

impl LoopbackAudioServer {
    /// Starts an authenticated loopback audio server for `audio_dir` with default limits
    /// (`max_connections = 8`, `max_file_bytes = 256 MiB`).
    pub fn start(audio_dir: &Path) -> Result<Self, AudioIoError> {
        Self::start_with_limits(
            audio_dir,
            MAX_CONCURRENT_CONNECTIONS,
            MAX_SERVED_AUDIO_BYTES,
        )
    }

    /// Starts an authenticated loopback audio server with explicit bounded limits
    /// (clamped to `1..=MAX_CONCURRENT_CONNECTIONS` and `<= MAX_SERVED_AUDIO_BYTES`).
    pub fn start_with_limits(
        audio_dir: &Path,
        max_connections: usize,
        max_file_bytes: u64,
    ) -> Result<Self, AudioIoError> {
        let canonical_audio_dir = validate_and_canonicalize_dir(audio_dir)?;
        let token_hex = generate_hex_token_256()?;
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))?;
        let addr = listener.local_addr()?;
        listener.set_nonblocking(true)?;

        let shared = Arc::new(ServerShared {
            canonical_audio_dir,
            token_hex,
            bind_port: addr.port(),
            max_connections: max_connections.clamp(1, MAX_CONCURRENT_CONNECTIONS),
            max_file_bytes: max_file_bytes.min(MAX_SERVED_AUDIO_BYTES),
            active_connections: AtomicUsize::new(0),
            shutdown: AtomicBool::new(false),
        });

        let thread_shared = Arc::clone(&shared);
        let accept_thread = thread::Builder::new()
            .name("keyleaf-loopback-audio".to_string())
            .spawn(move || run_accept_loop(listener, thread_shared))?;

        Ok(Self {
            addr,
            shared,
            accept_thread: Some(accept_thread),
        })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.addr.port())
    }

    pub fn active_connections(&self) -> usize {
        self.shared.active_connections.load(Ordering::Acquire)
    }

    /// Builds an authenticated loopback URL for a safe `.wav` or `.ogg` filename.
    pub fn url_for_file(&self, filename: &str) -> Result<String, AudioIoError> {
        validate_safe_audio_filename(filename, &["wav", "ogg"])?;
        Ok(format!(
            "http://127.0.0.1:{}/{}/{}",
            self.addr.port(),
            self.shared.token_hex.as_str(),
            filename
        ))
    }

    /// Returns the authenticated request path (`/<token>/<filename>`) for a safe `.wav`/`.ogg` filename.
    pub fn path_for_file(&self, filename: &str) -> Result<String, AudioIoError> {
        validate_safe_audio_filename(filename, &["wav", "ogg"])?;
        Ok(format!("/{}/{}", self.shared.token_hex.as_str(), filename))
    }

    /// Stops accepting new connections and joins the listener and worker threads cleanly.
    pub fn shutdown(mut self) {
        self.shutdown_inner();
    }

    fn shutdown_inner(&mut self) {
        self.shared.shutdown.store(true, Ordering::Release);
        let _ = TcpStream::connect_timeout(&self.addr, Duration::from_millis(100));
        if let Some(handle) = self.accept_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for LoopbackAudioServer {
    fn drop(&mut self) {
        self.shutdown_inner();
    }
}

fn run_accept_loop(listener: TcpListener, shared: Arc<ServerShared>) {
    let mut workers: Vec<JoinHandle<()>> = Vec::new();
    while !shared.shutdown.load(Ordering::Acquire) {
        workers.retain(|h| !h.is_finished());
        match listener.accept() {
            Ok((mut stream, peer)) => {
                if shared.shutdown.load(Ordering::Acquire) {
                    break;
                }
                if !peer.ip().is_loopback() {
                    send_immediate_rejection(&mut stream, "403 Forbidden");
                    continue;
                }
                if !try_acquire_connection_slot(&shared) {
                    send_immediate_rejection(&mut stream, "503 Service Unavailable");
                    continue;
                }
                let worker_shared = Arc::clone(&shared);
                match thread::Builder::new()
                    .name("keyleaf-audio-conn".to_string())
                    .spawn(move || {
                        let _slot = ConnectionSlotGuard {
                            shared: Arc::clone(&worker_shared),
                        };
                        handle_client_connection(stream, &worker_shared);
                    }) {
                    Ok(handle) => workers.push(handle),
                    Err(_) => {
                        shared.active_connections.fetch_sub(1, Ordering::AcqRel);
                    }
                }
            }
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(15));
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => {
                thread::sleep(Duration::from_millis(25));
            }
        }
    }

    for handle in workers {
        let _ = handle.join();
    }
}

fn send_immediate_rejection(stream: &mut TcpStream, status: &str) {
    // Accepted sockets inherit non-blocking mode from the listener on Windows and macOS.
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
    let _ = write_simple_status(stream, status, None);
    // Graceful half-close + brief receive drain avoids Windows Winsock sending TCP RST
    // (WSAECONNRESET 10054) while unread request bytes sit in the socket receive buffer.
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(25)));
    let mut discard = [0u8; 512];
    for _ in 0..4 {
        match stream.read(&mut discard) {
            Ok(0) | Err(_) => break,
            Ok(_) => continue,
        }
    }
}

fn try_acquire_connection_slot(shared: &ServerShared) -> bool {
    let mut current = shared.active_connections.load(Ordering::Acquire);
    while current < shared.max_connections {
        match shared.active_connections.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return true,
            Err(observed) => current = observed,
        }
    }
    false
}

fn read_request_headers(
    stream: &mut TcpStream,
    shutdown: &AtomicBool,
) -> Result<Option<Vec<u8>>, &'static str> {
    let deadline = Instant::now() + SOCKET_READ_TIMEOUT;
    let mut buf = Vec::with_capacity(512);
    let mut chunk = [0u8; 512];

    loop {
        if shutdown.load(Ordering::Acquire) {
            return Ok(None);
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return Err("408 Request Timeout");
        };
        let _ = stream.set_read_timeout(Some(remaining.min(SOCKET_POLL_SLICE)));
        match stream.read(&mut chunk) {
            Ok(0) => return Ok(None),
            Ok(n) => {
                if buf.len().saturating_add(n) > MAX_REQUEST_HEADER_BYTES {
                    return Err("431 Request Header Fields Too Large");
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(end_idx) = find_header_terminator(&buf) {
                    buf.truncate(end_idx);
                    return Ok(Some(buf));
                }
            }
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                continue;
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return Ok(None),
        }
    }
}

fn find_header_terminator(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

fn is_allowed_host_header(host: &str, bind_port: u16) -> bool {
    let trimmed = host.trim();
    if trimmed == "127.0.0.1" {
        return true;
    }
    trimmed
        .strip_prefix("127.0.0.1:")
        .is_some_and(|port_str| port_str == bind_port.to_string())
}

fn handle_client_connection(mut stream: TcpStream, shared: &ServerShared) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_write_timeout(Some(SOCKET_WRITE_TIMEOUT));

    let raw_headers = match read_request_headers(&mut stream, &shared.shutdown) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return,
        Err(status) => {
            let _ = write_simple_status(&mut stream, status, None);
            return;
        }
    };

    let Ok(header_text) = std::str::from_utf8(&raw_headers) else {
        let _ = write_simple_status(&mut stream, "400 Bad Request", None);
        return;
    };

    let mut lines = header_text.split("\r\n");
    let Some(request_line) = lines.next() else {
        let _ = write_simple_status(&mut stream, "400 Bad Request", None);
        return;
    };
    if request_line.bytes().any(|b| b < 0x20 || b == 0x7f) {
        let _ = write_simple_status(&mut stream, "400 Bad Request", None);
        return;
    }

    let mut parts = request_line.split(' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        let _ = write_simple_status(&mut stream, "400 Bad Request", None);
        return;
    };

    let is_http_11 = match version {
        "HTTP/1.1" => true,
        "HTTP/1.0" => false,
        _ => {
            let _ = write_simple_status(&mut stream, "505 HTTP Version Not Supported", None);
            return;
        }
    };

    let mut host_header: Option<&str> = None;
    let mut range_header: Option<&str> = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            let _ = write_simple_status(&mut stream, "400 Bad Request", None);
            return;
        };
        let name = name.trim();
        let value = value.trim();
        if name.is_empty()
            || name.bytes().any(|b| b <= 0x20 || b >= 0x7f)
            || value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
        {
            let _ = write_simple_status(&mut stream, "400 Bad Request", None);
            return;
        }
        if name.eq_ignore_ascii_case("host") {
            if host_header.is_some() {
                let _ = write_simple_status(&mut stream, "400 Bad Request", None);
                return;
            }
            host_header = Some(value);
        } else if name.eq_ignore_ascii_case("range") {
            if range_header.is_some() {
                let _ = write_simple_status(&mut stream, "400 Bad Request", None);
                return;
            }
            range_header = Some(value);
        }
    }

    match host_header {
        Some(host) if !is_allowed_host_header(host, shared.bind_port) => {
            let _ = write_simple_status(&mut stream, "403 Forbidden", None);
            return;
        }
        None if is_http_11 => {
            let _ = write_simple_status(&mut stream, "400 Bad Request", None);
            return;
        }
        _ => {}
    }

    let is_head = match method {
        "GET" => false,
        "HEAD" => true,
        _ => {
            let _ = write_simple_status(
                &mut stream,
                "405 Method Not Allowed",
                Some("Allow: GET, HEAD\r\n"),
            );
            return;
        }
    };

    // Reject percent-encoding (including double-% smuggling), queries, fragments, backslashes, NUL.
    if !target.starts_with('/')
        || target.contains('%')
        || target.contains('?')
        || target.contains('#')
        || target.contains('\\')
        || target.contains('\0')
        || target.contains("..")
    {
        let _ = write_simple_status(&mut stream, "400 Bad Request", None);
        return;
    }

    let rest = &target[1..];
    let Some((provided_token, filename)) = rest.split_once('/') else {
        let _ = write_simple_status(&mut stream, "403 Forbidden", None);
        return;
    };
    if filename.contains('/') {
        let _ = write_simple_status(&mut stream, "400 Bad Request", None);
        return;
    }

    // Authenticate BEFORE inspecting the filesystem so unauthenticated callers cannot probe names.
    if !constant_time_eq(shared.token_hex.as_bytes(), provided_token.as_bytes()) {
        let _ = write_simple_status(&mut stream, "403 Forbidden", None);
        return;
    }

    if validate_safe_audio_filename(filename, &["wav", "ogg"]).is_err() {
        let _ = write_simple_status(&mut stream, "400 Bad Request", None);
        return;
    }

    let content_type = if filename.ends_with(".wav") {
        "audio/wav"
    } else {
        "audio/ogg"
    };

    let candidate = shared.canonical_audio_dir.join(filename);
    let sym_meta = match fs::symlink_metadata(&candidate) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let _ = write_simple_status(&mut stream, "404 Not Found", None);
            return;
        }
        Err(_) => {
            let _ = write_simple_status(&mut stream, "403 Forbidden", None);
            return;
        }
    };
    if is_symlink_or_reparse_point(&sym_meta) || !sym_meta.file_type().is_file() {
        let _ = write_simple_status(&mut stream, "403 Forbidden", None);
        return;
    }

    let mut file = match open_regular_file_nofollow(&candidate) {
        Ok(f) => f,
        Err(AudioIoError::Io(err)) if err.kind() == io::ErrorKind::NotFound => {
            let _ = write_simple_status(&mut stream, "404 Not Found", None);
            return;
        }
        Err(_) => {
            let _ = write_simple_status(&mut stream, "403 Forbidden", None);
            return;
        }
    };

    let Ok((_, opened_meta)) =
        verify_contained_regular_file(&shared.canonical_audio_dir, &candidate, &file)
    else {
        let _ = write_simple_status(&mut stream, "403 Forbidden", None);
        return;
    };

    let file_len = opened_meta.len();
    if file_len > shared.max_file_bytes {
        let _ = write_simple_status(&mut stream, "413 Payload Too Large", None);
        return;
    }

    if let Some(raw_range) = range_header {
        match parse_byte_range(raw_range, file_len) {
            Ok((start, end)) => {
                let Some(content_len) = (end - start).checked_add(1) else {
                    let _ = write_range_not_satisfiable(&mut stream, file_len);
                    return;
                };
                if !is_head && file.seek(SeekFrom::Start(start)).is_err() {
                    let _ = write_simple_status(&mut stream, "500 Internal Server Error", None);
                    return;
                }
                let head = format!(
                    "HTTP/1.1 206 Partial Content\r\n\
                     Content-Type: {content_type}\r\n\
                     Content-Length: {content_len}\r\n\
                     Content-Range: bytes {start}-{end}/{file_len}\r\n\
                     Accept-Ranges: bytes\r\n\
                     X-Content-Type-Options: nosniff\r\n\
                     Cache-Control: no-store\r\n\
                     Connection: close\r\n\r\n"
                );
                if stream.write_all(head.as_bytes()).is_err() {
                    return;
                }
                if !is_head {
                    let _ =
                        stream_file_bytes(&mut file, &mut stream, content_len, &shared.shutdown);
                }
            }
            Err(RangeParseError::Unsatisfiable) => {
                let _ = write_range_not_satisfiable(&mut stream, file_len);
            }
        }
    } else {
        let head = format!(
            "HTTP/1.1 200 OK\r\n\
             Content-Type: {content_type}\r\n\
             Content-Length: {file_len}\r\n\
             Accept-Ranges: bytes\r\n\
             X-Content-Type-Options: nosniff\r\n\
             Cache-Control: no-store\r\n\
             Connection: close\r\n\r\n"
        );
        if stream.write_all(head.as_bytes()).is_err() {
            return;
        }
        if !is_head {
            let _ = stream_file_bytes(&mut file, &mut stream, file_len, &shared.shutdown);
        }
    }
}

#[cfg(unix)]
const fn unix_nofollow_flag() -> Option<i32> {
    #[cfg(target_os = "macos")]
    {
        Some(0x0100)
    }
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "aarch64", target_arch = "arm", target_arch = "m68k")
    ))]
    {
        Some(0o100000)
    }
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "riscv64",
            target_arch = "riscv32",
            target_arch = "s390x",
            target_arch = "loongarch64"
        )
    ))]
    {
        Some(0o400000)
    }
    #[cfg(not(any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(
                target_arch = "aarch64",
                target_arch = "arm",
                target_arch = "m68k",
                target_arch = "x86_64",
                target_arch = "x86",
                target_arch = "riscv64",
                target_arch = "riscv32",
                target_arch = "s390x",
                target_arch = "loongarch64"
            )
        )
    )))]
    {
        None
    }
}

fn open_regular_file_nofollow(path: &Path) -> Result<File, AudioIoError> {
    open_file_nofollow(path, false, false)
}

fn stream_file_bytes(
    file: &mut File,
    stream: &mut TcpStream,
    mut remaining: u64,
    shutdown: &AtomicBool,
) -> io::Result<()> {
    let mut buf = vec![0u8; STREAM_BUFFER_BYTES];
    while remaining > 0 {
        if shutdown.load(Ordering::Acquire) {
            break;
        }
        let to_read = (remaining as usize).min(buf.len());
        match file.read(&mut buf[..to_read]) {
            Ok(0) => break,
            Ok(n) => {
                stream.write_all(&buf[..n])?;
                remaining -= n as u64;
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    stream.flush()
}

fn write_simple_status(
    stream: &mut TcpStream,
    status: &str,
    extra_headers: Option<&str>,
) -> io::Result<()> {
    let extra = extra_headers.unwrap_or("");
    let resp = format!(
        "HTTP/1.1 {status}\r\n\
         {extra}\
         Content-Length: 0\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n"
    );
    stream.write_all(resp.as_bytes())?;
    stream.flush()
}

fn write_range_not_satisfiable(stream: &mut TcpStream, file_len: u64) -> io::Result<()> {
    let extra = format!("Content-Range: bytes */{file_len}\r\nAccept-Ranges: bytes\r\n");
    write_simple_status(stream, "416 Range Not Satisfiable", Some(&extra))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicU64;

    use super::*;

    static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let n = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path = std::env::temp_dir().join(format!("keyleaf_{prefix}_{pid}_{n}"));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn send_raw_http(addr: SocketAddr, req: &str) -> (String, Vec<u8>) {
        let mut stream = TcpStream::connect(addr).expect("connect loopback");
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .expect("read timeout");
        stream.write_all(req.as_bytes()).expect("write request");
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).expect("read response");
        let split = find_header_terminator(&raw).expect("CRLFCRLF terminator");
        let headers = String::from_utf8(raw[..split].to_vec()).expect("utf8 headers");
        (headers, raw[split..].to_vec())
    }

    #[test]
    fn wav_recorder_writes_rfc_valid_header_syncs_incrementally_and_survives_drop() {
        let dir = TempDirGuard::new("wav_rec");
        let mut rec = WavFileRecorder::create(&dir.path, "lecture_01.wav").expect("create wav");
        assert_eq!(rec.sync_count(), 1);

        // Write 1.0 second of 16 kHz mono audio (16,000 samples = 32,000 bytes -> triggers auto-sync!)
        let mut one_sec = vec![0.5_f32; 16_000];
        one_sec[0] = f32::NAN;
        one_sec[1] = f32::INFINITY;
        one_sec[2] = -1.5;
        one_sec[3] = 1.5;
        rec.append_f32_samples(&one_sec).expect("append 1s");
        assert_eq!(rec.data_bytes(), 32_000);
        assert_eq!(rec.duration_ms(), 1_000);
        assert!(rec.sync_count() >= 2, "must auto-sync after ~1s of audio");

        // Append extra half second and drop WITHOUT calling finalize() to simulate unwind/crash
        rec.append_pcm16_samples(&vec![1234_i16; 8_000])
            .expect("append 0.5s");
        let path = rec.path().to_path_buf();
        drop(rec);

        let bytes = fs::read(&path).expect("read wav");
        let expected_data: u32 = 32_000 + 16_000;
        assert_eq!(bytes.len(), WAV_HEADER_BYTES + expected_data as usize);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(
            u32::from_le_bytes(bytes[4..8].try_into().unwrap()),
            expected_data + 36
        );
        assert_eq!(&bytes[8..12], b"WAVE");
        assert_eq!(&bytes[12..16], b"fmt ");
        assert_eq!(u32::from_le_bytes(bytes[16..20].try_into().unwrap()), 16);
        assert_eq!(u16::from_le_bytes(bytes[20..22].try_into().unwrap()), 1); // PCM
        assert_eq!(u16::from_le_bytes(bytes[22..24].try_into().unwrap()), 1); // mono
        assert_eq!(
            u32::from_le_bytes(bytes[24..28].try_into().unwrap()),
            16_000
        );
        assert_eq!(
            u32::from_le_bytes(bytes[28..32].try_into().unwrap()),
            32_000
        );
        assert_eq!(u16::from_le_bytes(bytes[32..34].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(bytes[34..36].try_into().unwrap()), 16);
        assert_eq!(&bytes[36..40], b"data");
        assert_eq!(
            u32::from_le_bytes(bytes[40..44].try_into().unwrap()),
            expected_data
        );

        // Verify NaN/Inf/-1.5/1.5 sample sanitization
        assert_eq!(i16::from_le_bytes(bytes[44..46].try_into().unwrap()), 0);
        assert_eq!(i16::from_le_bytes(bytes[46..48].try_into().unwrap()), 0);
        assert_eq!(
            i16::from_le_bytes(bytes[48..50].try_into().unwrap()),
            i16::MIN
        );
        assert_eq!(
            i16::from_le_bytes(bytes[50..52].try_into().unwrap()),
            i16::MAX
        );
    }

    #[test]
    fn wav_recorder_enforces_filename_safety_and_max_size() {
        let dir = TempDirGuard::new("wav_guard");
        for bad in [
            "",
            "../escape.wav",
            "sub/file.wav",
            "sub\\file.wav",
            "bad\0name.wav",
            ".hidden.wav",
            "note.ogg",
            "note.WAV",
            "CON.wav",
            "nul.extra.wav",
            "COM1.wav",
            "a%2eb.wav",
            "file name.wav",
            "a:b.wav",
        ] {
            assert!(
                matches!(
                    WavFileRecorder::create(&dir.path, bad),
                    Err(AudioIoError::InvalidFilename)
                ),
                "expected InvalidFilename for '{bad}'"
            );
        }

        let mut capped =
            WavFileRecorder::create_with_max_data_bytes(&dir.path, "small.wav", 8).expect("create");
        capped.append_pcm16_samples(&[1, 2, 3, 4]).expect("fit 8B");
        assert!(matches!(
            capped.append_pcm16_samples(&[5]),
            Err(AudioIoError::MaxSizeExceeded { max_bytes: 8 })
        ));
        let summary = capped.finalize().expect("finalize");
        assert_eq!(summary.data_bytes, 8);
        assert_eq!(summary.total_bytes, 52);
    }

    #[test]
    fn parse_byte_range_handles_standard_and_overflow_cases() {
        assert_eq!(parse_byte_range("bytes=0-0", 100), Ok((0, 0)));
        assert_eq!(parse_byte_range("bytes=10-20", 100), Ok((10, 20)));
        assert_eq!(parse_byte_range("bytes=50-9999", 100), Ok((50, 99)));
        assert_eq!(parse_byte_range("bytes=90-", 100), Ok((90, 99)));
        assert_eq!(parse_byte_range("bytes=-10", 100), Ok((90, 99)));
        assert_eq!(parse_byte_range("bytes=-500", 100), Ok((0, 99)));
        assert_eq!(parse_byte_range("BYTES=0-4", 10), Ok((0, 4)));

        for bad in [
            "items=0-5",
            "bytes=",
            "bytes=-",
            "bytes=-0",
            "bytes=100-105",
            "bytes=100-",
            "bytes=20-10",
            "bytes=+0-5",
            "bytes=0-+5",
            "bytes=0-1, 2-3",
            "bytes=999999999999999999999999999-1",
            "bytes=0-999999999999999999999999999",
            "bytes=-999999999999999999999999999",
            "bytes=abc-def",
        ] {
            assert_eq!(
                parse_byte_range(bad, 100),
                Err(RangeParseError::Unsatisfiable),
                "expected unsatisfiable for '{bad}'"
            );
        }
        assert_eq!(
            parse_byte_range("bytes=0-0", 0),
            Err(RangeParseError::Unsatisfiable)
        );
    }

    #[test]
    fn loopback_server_serves_get_head_ranges_and_security_headers() {
        let dir = TempDirGuard::new("srv_ok");
        let payload: Vec<u8> = (0u8..=255).cycle().take(150_000).collect(); // > 2x 64 KiB streaming buffer
        fs::write(dir.path.join("sample.wav"), &payload).expect("write wav");
        fs::write(dir.path.join("sample.ogg"), b"OggS123456").expect("write ogg");

        let server = LoopbackAudioServer::start(&dir.path).expect("start server");
        assert_eq!(server.addr().ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));

        // Debug must redact token
        let dbg = format!("{server:?}");
        let wav_path = server.path_for_file("sample.wav").expect("wav path");
        let token = wav_path.split('/').nth(1).expect("token");
        assert_eq!(token.len(), AUTH_TOKEN_HEX_LEN);
        assert!(!dbg.contains(token));

        let host = format!("127.0.0.1:{}", server.port());

        // Full GET 200 OK (streaming > 64 KiB)
        let (h200, body200) = send_raw_http(
            server.addr(),
            &format!("GET {wav_path} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        );
        assert!(h200.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(h200.contains("Content-Type: audio/wav\r\n"));
        assert!(h200.contains("Content-Length: 150000\r\n"));
        assert!(h200.contains("X-Content-Type-Options: nosniff\r\n"));
        assert!(h200.contains("Cache-Control: no-store\r\n"));
        assert!(h200.contains("Accept-Ranges: bytes\r\n"));
        assert!(
            !h200
                .to_ascii_lowercase()
                .contains("access-control-allow-origin")
        );
        assert_eq!(body200, payload);

        // HEAD returns headers and zero body
        let ogg_path = server.path_for_file("sample.ogg").expect("ogg path");
        let (h_head, body_head) = send_raw_http(
            server.addr(),
            &format!("HEAD {ogg_path} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        );
        assert!(h_head.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(h_head.contains("Content-Type: audio/ogg\r\n"));
        assert!(h_head.contains("Content-Length: 10\r\n"));
        assert!(body_head.is_empty());

        // 206 Partial Content
        let (h206, body206) = send_raw_http(
            server.addr(),
            &format!("GET {wav_path} HTTP/1.1\r\nHost: {host}\r\nRange: bytes=1000-70999\r\n\r\n"),
        );
        assert!(h206.starts_with("HTTP/1.1 206 Partial Content\r\n"));
        assert!(h206.contains("Content-Range: bytes 1000-70999/150000\r\n"));
        assert!(h206.contains("Content-Length: 70000\r\n"));
        assert_eq!(body206, &payload[1000..=70999]);

        // HEAD with Range returns 206 and zero body
        let (hh206, bh206) = send_raw_http(
            server.addr(),
            &format!("HEAD {ogg_path} HTTP/1.1\r\nHost: {host}\r\nRange: bytes=-4\r\n\r\n"),
        );
        assert!(hh206.starts_with("HTTP/1.1 206 Partial Content\r\n"));
        assert!(hh206.contains("Content-Range: bytes 6-9/10\r\n"));
        assert!(hh206.contains("Content-Length: 4\r\n"));
        assert!(bh206.is_empty());

        // 416 Range Not Satisfiable (out of bounds & overflow)
        let (h416, b416) = send_raw_http(
            server.addr(),
            &format!("GET {ogg_path} HTTP/1.1\r\nHost: {host}\r\nRange: bytes=999-1000\r\n\r\n"),
        );
        assert!(h416.starts_with("HTTP/1.1 416 Range Not Satisfiable\r\n"));
        assert!(h416.contains("Content-Range: bytes */10\r\n"));
        assert!(b416.is_empty());

        let (h416_ovf, _) = send_raw_http(
            server.addr(),
            &format!(
                "GET {ogg_path} HTTP/1.1\r\nHost: {host}\r\nRange: bytes=0-99999999999999999999999\r\n\r\n"
            ),
        );
        assert!(h416_ovf.starts_with("HTTP/1.1 416 Range Not Satisfiable\r\n"));

        server.shutdown();
    }

    #[test]
    fn loopback_server_blocks_bad_tokens_traversal_double_percent_host_methods_and_oversized() {
        let dir = TempDirGuard::new("srv_sec");
        fs::write(dir.path.join("ok.wav"), b"RIFF1234WAVE").expect("write ok");
        fs::write(dir.path.join("big.wav"), vec![0u8; 2048]).expect("write big");
        fs::write(dir.path.join("secret.txt"), b"nope").expect("write txt");
        fs::create_dir_all(dir.path.join("nested.wav")).expect("create dir named .wav");

        let server = LoopbackAudioServer::start_with_limits(&dir.path, 2, 1024).expect("start");
        let valid_path = server.path_for_file("ok.wav").expect("path");
        let token = valid_path.split('/').nth(1).expect("token");
        let wrong_token = "0".repeat(AUTH_TOKEN_HEX_LEN);
        let host = format!("127.0.0.1:{}", server.port());

        // Wrong token -> 403 (even on nonexistent file so no probing)
        for p in [
            format!("/{wrong_token}/ok.wav"),
            format!("/{wrong_token}/missing.wav"),
            "/short/ok.wav".to_string(),
        ] {
            let (h, b) = send_raw_http(
                server.addr(),
                &format!("GET {p} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            );
            assert!(h.starts_with("HTTP/1.1 403 Forbidden\r\n"), "path {p}: {h}");
            assert!(b.is_empty());
        }

        // DNS-rebinding Host header -> 403
        let (h_host, _) = send_raw_http(
            server.addr(),
            &format!("GET {valid_path} HTTP/1.1\r\nHost: evil.example.com\r\n\r\n"),
        );
        assert!(h_host.starts_with("HTTP/1.1 403 Forbidden\r\n"));

        // Unsupported method -> 405
        let (h_post, _) = send_raw_http(
            server.addr(),
            &format!("POST {valid_path} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        );
        assert!(h_post.starts_with("HTTP/1.1 405 Method Not Allowed\r\n"));

        // Path traversal, single-% and double-% smuggling, non-audio extension, extra slash
        for bad_target in [
            format!("/{token}/../secret.txt"),
            format!("/{token}/%2e%2e/secret.txt"),
            format!("/{token}/%252e%252e%252fok.wav"),
            format!("/{token}/ok%252ewav"),
            format!("/{token}/sub/ok.wav"),
            format!("/{token}/ok.wav?foo=1"),
            format!("/{token}/secret.txt"),
            format!("/{token}/CON.wav"),
            format!("/{token}\\ok.wav"),
        ] {
            let (h, b) = send_raw_http(
                server.addr(),
                &format!("GET {bad_target} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            );
            assert!(
                h.starts_with("HTTP/1.1 400 Bad Request\r\n"),
                "bad target {bad_target}: {h}"
            );
            assert!(b.is_empty());
        }

        // Directory masquerading as `.wav` -> 403
        let (h_dir, _) = send_raw_http(
            server.addr(),
            &format!("GET /{token}/nested.wav HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        );
        assert!(h_dir.starts_with("HTTP/1.1 403 Forbidden\r\n"));

        // Oversized file -> 413
        let (h_big, _) = send_raw_http(
            server.addr(),
            &format!("GET /{token}/big.wav HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        );
        assert!(h_big.starts_with("HTTP/1.1 413 Payload Too Large\r\n"));

        // Missing valid filename -> 404
        let (h_404, _) = send_raw_http(
            server.addr(),
            &format!("GET /{token}/absent.wav HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        );
        assert!(h_404.starts_with("HTTP/1.1 404 Not Found\r\n"));

        // Duplicate Range headers -> 400
        let (h_dup, _) = send_raw_http(
            server.addr(),
            &format!(
                "GET {valid_path} HTTP/1.1\r\nHost: {host}\r\nRange: bytes=0-1\r\nRange: bytes=2-3\r\n\r\n"
            ),
        );
        assert!(h_dup.starts_with("HTTP/1.1 400 Bad Request\r\n"));

        // Concurrent connection limit (limit=2): hold 2 sockets open without finishing headers,
        // wait until both slots are acquired, verify 3rd gets 503 Service Unavailable.
        let mut hold1 = TcpStream::connect(server.addr()).expect("hold1");
        hold1.write_all(b"GET ").expect("partial1");
        let mut hold2 = TcpStream::connect(server.addr()).expect("hold2");
        hold2.write_all(b"GET ").expect("partial2");
        let wait_start = Instant::now();
        while server.active_connections() < 2 && wait_start.elapsed() < Duration::from_secs(2) {
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(server.active_connections(), 2);

        let (h_503, _) = send_raw_http(
            server.addr(),
            &format!("GET {valid_path} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        );
        assert!(
            h_503.starts_with("HTTP/1.1 503 Service Unavailable\r\n"),
            "expected 503, got {h_503}"
        );

        drop(hold1);
        drop(hold2);
        server.shutdown();
    }

    #[test]
    fn loopback_server_rejects_symlinks_when_os_permits_creating_them() {
        let dir = TempDirGuard::new("srv_sym");
        let outside = TempDirGuard::new("srv_sym_outside");
        let target = outside.path.join("outside.wav");
        fs::write(&target, b"SECRET_AUDIO").expect("write outside");
        let link = dir.path.join("linked.wav");

        #[cfg(unix)]
        let link_res = std::os::unix::fs::symlink(&target, &link);
        #[cfg(windows)]
        let link_res = std::os::windows::fs::symlink_file(&target, &link);

        if link_res.is_err() {
            // Unprivileged Windows without Developer Mode cannot create file symlinks;
            // still verify directory symlink/junction guard via `is_symlink_or_reparse_point`.
            return;
        }

        let server = LoopbackAudioServer::start(&dir.path).expect("start");
        let link_path = server.path_for_file("linked.wav").expect("path");
        let host = format!("127.0.0.1:{}", server.port());
        let (h, b) = send_raw_http(
            server.addr(),
            &format!("GET {link_path} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        );
        assert!(h.starts_with("HTTP/1.1 403 Forbidden\r\n"), "got: {h}");
        assert!(b.is_empty());
        assert!(matches!(
            WavFileRecorder::create(&dir.path, "linked.wav"),
            Err(AudioIoError::PathContainmentViolation)
        ));
    }

    #[test]
    fn constant_time_eq_checks_exact_bytes_and_length() {
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
        assert!(!constant_time_eq(b"abcdef", b"abcde"));
        assert!(!constant_time_eq(b"abcdef", b"abcdefg"));
        assert!(!constant_time_eq(b"abcdef", b""));
    }

    #[test]
    fn wav_recorder_open_or_create_creates_new_and_appends_to_finalized_wav() {
        let dir = TempDirGuard::new("wav_append");

        // Missing file -> creates new WAV
        let mut rec1 = WavFileRecorder::open_or_create(&dir.path, "lecture_resume.wav")
            .expect("create when missing");
        assert_eq!(rec1.data_bytes(), 0);
        let part1: [i16; 4] = [100, -200, 300, -400];
        rec1.append_pcm16_samples(&part1).expect("append part 1");
        let summary1 = rec1.finalize().expect("finalize part 1");
        assert_eq!(summary1.data_bytes, 8);
        assert_eq!(summary1.sample_count, 4);
        assert_eq!(summary1.total_bytes, 52);

        // Existing finalized WAV -> opens in append mode preserving prior samples
        let mut rec2 = WavFileRecorder::open_or_create(&dir.path, "lecture_resume.wav")
            .expect("reopen finalized wav");
        assert_eq!(rec2.data_bytes(), 8);
        let part2: [i16; 3] = [500, -600, 700];
        rec2.append_pcm16_samples(&part2).expect("append part 2");
        let summary2 = rec2.finalize().expect("finalize part 2");
        assert_eq!(summary2.data_bytes, 14);
        assert_eq!(summary2.sample_count, 7);
        assert_eq!(summary2.total_bytes, 58);

        let bytes = fs::read(&summary2.path).expect("read combined wav");
        assert_eq!(bytes.len(), WAV_HEADER_BYTES + 14);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 14 + 36);
        assert_eq!(&bytes[8..12], b"WAVE");
        assert_eq!(&bytes[36..40], b"data");
        assert_eq!(u32::from_le_bytes(bytes[40..44].try_into().unwrap()), 14);

        let decoded: Vec<i16> = bytes[WAV_HEADER_BYTES..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&c| i16::from_le_bytes(c))
            .collect();
        assert_eq!(decoded, vec![100, -200, 300, -400, 500, -600, 700]);
    }

    #[test]
    fn wav_recorder_open_or_create_recovers_unsynced_and_odd_byte_truncated_wav() {
        let dir = TempDirGuard::new("wav_recover");
        let wav_path = dir.path.join("crashed.wav");

        // Simulate crash before header update with 6 valid PCM16 samples (12 bytes) + 1 stray odd byte
        let mut raw = build_wav_header(0).to_vec();
        let prior_samples: [i16; 6] = [11, -22, 33, -44, 55, -66];
        for s in prior_samples {
            raw.extend_from_slice(&s.to_le_bytes());
        }
        raw.push(0xAA); // stray incomplete half-sample byte from torn write
        fs::write(&wav_path, &raw).expect("write crashed wav");

        let mut rec =
            WavFileRecorder::open_or_create(&dir.path, "crashed.wav").expect("recover crashed wav");
        assert_eq!(rec.data_bytes(), 12);
        rec.append_pcm16_samples(&[77, -88])
            .expect("append after recovery");
        let summary = rec.finalize().expect("finalize recovered");
        assert_eq!(summary.data_bytes, 16);
        assert_eq!(summary.sample_count, 8);
        assert_eq!(summary.total_bytes, 60);

        let bytes = fs::read(&wav_path).expect("read recovered wav");
        assert_eq!(bytes.len(), 60);
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 16 + 36);
        assert_eq!(u32::from_le_bytes(bytes[40..44].try_into().unwrap()), 16);
        let decoded: Vec<i16> = bytes[WAV_HEADER_BYTES..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&c| i16::from_le_bytes(c))
            .collect();
        assert_eq!(decoded, vec![11, -22, 33, -44, 55, -66, 77, -88]);

        // Also recover when header claims MORE bytes than file length (truncated file)
        let trunc_path = dir.path.join("truncated.wav");
        let mut trunc = build_wav_header(1_000).to_vec();
        for s in [1_i16, 2, 3] {
            trunc.extend_from_slice(&s.to_le_bytes());
        }
        fs::write(&trunc_path, &trunc).expect("write truncated wav");

        let mut rec_trunc = WavFileRecorder::open_or_create(&dir.path, "truncated.wav")
            .expect("recover truncated wav");
        assert_eq!(rec_trunc.data_bytes(), 6);
        rec_trunc.append_pcm16_samples(&[4]).expect("append");
        let sum_trunc = rec_trunc.finalize().expect("finalize");
        assert_eq!(sum_trunc.data_bytes, 8);
        assert_eq!(sum_trunc.sample_count, 4);
    }

    #[test]
    fn wav_recorder_open_or_create_rejects_symlinks_traversal_and_corrupted_headers() {
        let dir = TempDirGuard::new("wav_open_sec");

        for bad_name in ["../escape.wav", "sub/a.wav", "CON.wav", "a.ogg", ""] {
            assert!(
                matches!(
                    WavFileRecorder::open_or_create(&dir.path, bad_name),
                    Err(AudioIoError::InvalidFilename)
                ),
                "expected InvalidFilename for '{bad_name}'"
            );
        }

        // Directory masquerading as .wav -> PathContainmentViolation
        fs::create_dir_all(dir.path.join("dir_as.wav")).expect("mkdir");
        assert!(matches!(
            WavFileRecorder::open_or_create(&dir.path, "dir_as.wav"),
            Err(AudioIoError::PathContainmentViolation)
        ));

        // Truncated below 44 bytes -> InvalidData
        fs::write(dir.path.join("short.wav"), b"RIFF1234").expect("write short");
        match WavFileRecorder::open_or_create(&dir.path, "short.wav") {
            Err(AudioIoError::Io(e)) => assert_eq!(e.kind(), io::ErrorKind::InvalidData),
            other => panic!("expected InvalidData for short file, got {other:?}"),
        }

        // Non-WAV garbage -> InvalidData
        fs::write(dir.path.join("garbage.wav"), vec![0xFFu8; 64]).expect("write garbage");
        match WavFileRecorder::open_or_create(&dir.path, "garbage.wav") {
            Err(AudioIoError::Io(e)) => assert_eq!(e.kind(), io::ErrorKind::InvalidData),
            other => panic!("expected InvalidData for garbage, got {other:?}"),
        }

        // Wrong format fields (wrong sample rate, stereo, float32 format, bad data tag) -> InvalidData
        let mut wrong_rate = build_wav_header(0);
        wrong_rate[24..28].copy_from_slice(&48_000u32.to_le_bytes());
        fs::write(dir.path.join("wrong_rate.wav"), wrong_rate).expect("write wrong_rate");
        assert!(matches!(
            WavFileRecorder::open_or_create(&dir.path, "wrong_rate.wav"),
            Err(AudioIoError::Io(ref e)) if e.kind() == io::ErrorKind::InvalidData
        ));

        let mut wrong_channels = build_wav_header(0);
        wrong_channels[22..24].copy_from_slice(&2u16.to_le_bytes());
        fs::write(dir.path.join("wrong_ch.wav"), wrong_channels).expect("write wrong_ch");
        assert!(matches!(
            WavFileRecorder::open_or_create(&dir.path, "wrong_ch.wav"),
            Err(AudioIoError::Io(ref e)) if e.kind() == io::ErrorKind::InvalidData
        ));

        let mut wrong_fmt = build_wav_header(0);
        wrong_fmt[20..22].copy_from_slice(&3u16.to_le_bytes());
        fs::write(dir.path.join("wrong_fmt.wav"), wrong_fmt).expect("write wrong_fmt");
        assert!(matches!(
            WavFileRecorder::open_or_create(&dir.path, "wrong_fmt.wav"),
            Err(AudioIoError::Io(ref e)) if e.kind() == io::ErrorKind::InvalidData
        ));

        let mut wrong_data_tag = build_wav_header(0);
        wrong_data_tag[36..40].copy_from_slice(b"LIST");
        fs::write(dir.path.join("wrong_tag.wav"), wrong_data_tag).expect("write wrong_tag");
        assert!(matches!(
            WavFileRecorder::open_or_create(&dir.path, "wrong_tag.wav"),
            Err(AudioIoError::Io(ref e)) if e.kind() == io::ErrorKind::InvalidData
        ));

        // Symlink rejected when OS permits creating symlinks
        let outside = TempDirGuard::new("wav_open_sym_outside");
        let target = outside.path.join("outside.wav");
        fs::write(&target, build_wav_header(0)).expect("write outside wav");
        let link = dir.path.join("sym_open.wav");
        #[cfg(unix)]
        let link_res = std::os::unix::fs::symlink(&target, &link);
        #[cfg(windows)]
        let link_res = std::os::windows::fs::symlink_file(&target, &link);
        if link_res.is_ok() {
            assert!(matches!(
                WavFileRecorder::open_or_create(&dir.path, "sym_open.wav"),
                Err(AudioIoError::PathContainmentViolation)
            ));
        }
    }

    #[test]
    fn wav_recorder_open_or_create_enforces_combined_max_data_bytes() {
        let dir = TempDirGuard::new("wav_open_cap");

        let mut rec1 =
            WavFileRecorder::open_or_create_with_max_data_bytes(&dir.path, "cap.wav", 12)
                .expect("create capped");
        rec1.append_pcm16_samples(&[1, 2, 3, 4]).expect("append 8B");
        let _ = rec1.finalize().expect("finalize");

        // Reopen with cap 12: 4 more bytes fit, next 2 bytes exceed cap
        let mut rec2 =
            WavFileRecorder::open_or_create_with_max_data_bytes(&dir.path, "cap.wav", 12)
                .expect("reopen capped");
        assert_eq!(rec2.data_bytes(), 8);
        rec2.append_pcm16_samples(&[5, 6]).expect("fit 12B total");
        assert!(matches!(
            rec2.append_pcm16_samples(&[7]),
            Err(AudioIoError::MaxSizeExceeded { max_bytes: 12 })
        ));
        let sum2 = rec2.finalize().expect("finalize");
        assert_eq!(sum2.data_bytes, 12);

        // Existing 12B WAV opened with smaller cap (8B) fails closed immediately
        assert!(matches!(
            WavFileRecorder::open_or_create_with_max_data_bytes(&dir.path, "cap.wav", 8),
            Err(AudioIoError::MaxSizeExceeded { max_bytes: 8 })
        ));
    }

    #[test]
    fn wav_recorder_open_or_create_rejects_trailing_list_riff_chunk_fail_closed() {
        let dir = TempDirGuard::new("wav_list_chunk");
        let wav_path = dir.path.join("with_list.wav");

        // Multi-chunk WAV: 8 bytes PCM data + 20-byte trailing LIST/INFO metadata chunk
        let list_chunk = b"LIST\x0c\x00\x00\x00INFOINAM\x04\x00\x00\x00test";
        assert_eq!(list_chunk.len(), 24);
        let mut raw = build_wav_header(8).to_vec();
        let combined_riff_size = 36u32 + 8 + (list_chunk.len() as u32);
        raw[4..8].copy_from_slice(&combined_riff_size.to_le_bytes());
        for s in [10_i16, -20, 30, -40] {
            raw.extend_from_slice(&s.to_le_bytes());
        }
        raw.extend_from_slice(list_chunk);
        fs::write(&wav_path, &raw).expect("write multi-chunk wav");

        match WavFileRecorder::open_or_create(&dir.path, "with_list.wav") {
            Err(AudioIoError::Io(e)) => assert_eq!(e.kind(), io::ErrorKind::InvalidData),
            other => panic!("expected InvalidData for trailing LIST chunk, got {other:?}"),
        }
        assert_eq!(
            fs::read(&wav_path).expect("read original"),
            raw,
            "rejected multi-chunk WAV must remain untouched on disk"
        );
    }

    #[test]
    fn wav_recorder_recover_existing_duration_ms_handles_missing_torn_and_unsafe_paths() {
        let dir = TempDirGuard::new("wav_recover_dur");

        // Missing file returns Ok(None) WITHOUT creating any file on disk
        assert_eq!(
            WavFileRecorder::recover_existing_duration_ms(&dir.path, "missing.wav")
                .expect("missing ok"),
            None
        );
        assert!(!dir.path.join("missing.wav").exists());

        // Existing WAV with torn header (size=0) + odd trailing byte is repaired and reports exact duration
        let mut rec = WavFileRecorder::create(&dir.path, "torn.wav").expect("create");
        rec.append_pcm16_samples(&vec![100_i16; 16_000])
            .expect("write 1s");
        let wav_path = rec.finalize().expect("finalize").path;
        let mut raw = fs::read(&wav_path).expect("read");
        raw[4..8].copy_from_slice(&36u32.to_le_bytes());
        raw[40..44].copy_from_slice(&0u32.to_le_bytes());
        raw.push(0xAA);
        fs::write(&wav_path, raw).expect("corrupt header");

        let recovered = WavFileRecorder::recover_existing_duration_ms(&dir.path, "torn.wav")
            .expect("recover torn wav");
        assert_eq!(recovered, Some(1_000));
        let repaired = fs::read(&wav_path).expect("read repaired");
        assert_eq!(repaired.len(), 44 + 32_000);
        assert_eq!(&repaired[40..44], &32_000u32.to_le_bytes());

        // Path traversal fails closed
        assert!(WavFileRecorder::recover_existing_duration_ms(&dir.path, "../escape.wav").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn wav_recorder_open_or_create_and_server_reject_hardlinked_wav_target() {
        // Pure Unix hardlink + TOCTOU (dev, ino) containment predicate always runs on all Unixes
        assert!(is_single_link_matching_inode((1, 42, 100), (42, 100)));
        assert!(!is_single_link_matching_inode((2, 42, 100), (42, 100)));
        assert!(!is_single_link_matching_inode((0, 42, 100), (42, 100)));
        assert!(!is_single_link_matching_inode((1, 42, 100), (42, 101)));
        assert!(!is_single_link_matching_inode((1, 42, 100), (43, 100)));

        let dir = TempDirGuard::new("wav_hardlink");
        let outside = TempDirGuard::new("wav_hardlink_outside");
        let target = outside.path.join("outside_target.wav");

        let mut raw = build_wav_header(8).to_vec();
        for s in [1_i16, 2, 3, 4] {
            raw.extend_from_slice(&s.to_le_bytes());
        }
        fs::write(&target, &raw).expect("write outside wav");

        let hardlink = dir.path.join("hardlinked.wav");
        if let Err(err) = fs::hard_link(&target, &hardlink) {
            assert!(
                cfg!(target_os = "android") && err.kind() == io::ErrorKind::PermissionDenied,
                "unexpected hard_link failure on Unix: {err}"
            );
            return;
        }

        assert!(matches!(
            WavFileRecorder::open_or_create(&dir.path, "hardlinked.wav"),
            Err(AudioIoError::PathContainmentViolation)
        ));
        assert_eq!(
            fs::read(&target).expect("read target"),
            raw,
            "hardlinked target outside audio_dir must remain untouched"
        );

        let server = LoopbackAudioServer::start(&dir.path).expect("start server");
        let req_path = server.path_for_file("hardlinked.wav").expect("path");
        let host = format!("127.0.0.1:{}", server.port());
        let (h, b) = send_raw_http(
            server.addr(),
            &format!("GET {req_path} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        );
        assert!(h.starts_with("HTTP/1.1 403 Forbidden\r\n"), "got: {h}");
        assert!(b.is_empty());
        server.shutdown();
    }
}
