//! Audio capture seam (`PcmInputPort`), deterministic RMS dB speech energy gate,
//! pure-Rust RFC 7845 Ogg/Opus page parser/muxer + 80 ms pre-roll bitrate-interpolated
//! binary seek (zero `.ogg.idx` sidecar per ADR-002), and lecture-keyed `PlaybackEngine`.

use std::io::{Read, Seek, SeekFrom};

use thiserror::Error;

use crate::host_link::{
    CaptureSourceKind, CaptureSourceOption, PlaybackProjection, PlaybackTelemetryPayload,
};

/// Alias matching the architecture plan's capture source descriptor name.
pub type CaptureSourceDescriptor = CaptureSourceOption;

pub const OGG_CAPTURE_PATTERN: [u8; 4] = *b"OggS";
pub const OGG_FLAG_CONTINUATION: u8 = 0x01;
pub const OGG_FLAG_BOS: u8 = 0x02;
pub const OGG_FLAG_EOS: u8 = 0x04;
pub const OPUS_GRANULE_RATE_HZ: u64 = 48_000;
pub const OGG_SEEK_PRE_ROLL_MS: u64 = 80;
pub const OGG_MAX_BISECTION_ITERATIONS: usize = 12;
pub const NOISE_FLOOR_DB: f64 = -96.0;
pub const MIN_PLAYBACK_SPEED: f64 = 0.5;
pub const MAX_PLAYBACK_SPEED: f64 = 2.5;

#[derive(Debug, Error)]
pub enum AudioError {
    #[error("audio permission denied")]
    PermissionDenied,
    #[error("audio source not available: {0}")]
    UnknownSource(String),
    #[error("capture is not active")]
    NotCapturing,
    #[error("invalid playback speed: {0}")]
    InvalidSpeed(f64),
    #[error("invalid Ogg/Opus stream: {0}")]
    InvalidOggStream(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

// ============================================================================
// PcmInputPort Seam (Implemented by macOS AudioTapBridge & Windows WASAPI)
// ============================================================================

#[derive(Debug, Clone, PartialEq)]
pub struct PcmFrame {
    pub samples: Vec<f32>,
    pub sample_rate_hz: u32,
    pub channels: u16,
    pub timestamp_ms: u64,
}

/// Single OS audio-capture seam shared across macOS (`AudioTapBridge`) and Windows (`wasapi`).
pub trait PcmInputPort: Send {
    fn list_sources(&self) -> Vec<CaptureSourceOption>;
    fn start(&mut self, source_id: &str) -> Result<(), AudioError>;
    fn poll_frame(&mut self) -> Result<Option<PcmFrame>, AudioError>;
    fn stop(&mut self) -> Result<(), AudioError>;
}

/// Deterministic no-hardware `PcmInputPort` used in unit tests and headless runs.
#[derive(Debug, Clone)]
pub struct NullPcmInputPort {
    sources: Vec<CaptureSourceOption>,
    active_source: Option<String>,
}

impl Default for NullPcmInputPort {
    fn default() -> Self {
        Self::new(vec![CaptureSourceOption {
            id: "mic_default".to_string(),
            label: "Microphone".to_string(),
            kind: CaptureSourceKind::Mic,
        }])
    }
}

impl NullPcmInputPort {
    pub fn new(sources: Vec<CaptureSourceOption>) -> Self {
        Self {
            sources,
            active_source: None,
        }
    }

    pub fn active_source(&self) -> Option<&str> {
        self.active_source.as_deref()
    }
}

impl PcmInputPort for NullPcmInputPort {
    fn list_sources(&self) -> Vec<CaptureSourceOption> {
        self.sources.clone()
    }

    fn start(&mut self, source_id: &str) -> Result<(), AudioError> {
        if !self.sources.iter().any(|s| s.id == source_id) {
            return Err(AudioError::UnknownSource(source_id.to_string()));
        }
        self.active_source = Some(source_id.to_string());
        Ok(())
    }

    fn poll_frame(&mut self) -> Result<Option<PcmFrame>, AudioError> {
        if self.active_source.is_none() {
            return Err(AudioError::NotCapturing);
        }
        Ok(None)
    }

    fn stop(&mut self) -> Result<(), AudioError> {
        self.active_source = None;
        Ok(())
    }
}

// ============================================================================
// Deterministic Speech Energy / RMS dB Calculator
// ============================================================================

/// Computes RMS level in dBFS (`[-96.0, 0.0]`) for normalized `f32` PCM samples.
pub fn compute_rms_db(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        return NOISE_FLOOR_DB;
    }
    let mut sum_sq = 0.0_f64;
    let mut count = 0_usize;
    for &sample in samples {
        if sample.is_finite() {
            let clamped = f64::from(sample.clamp(-1.0, 1.0));
            sum_sq += clamped * clamped;
            count += 1;
        }
    }
    if count == 0 {
        return NOISE_FLOOR_DB;
    }
    let rms = (sum_sq / (count as f64)).sqrt();
    if rms <= 1.584_893_192_461_113_4e-5 {
        return NOISE_FLOOR_DB;
    }
    (20.0 * rms.log10()).clamp(NOISE_FLOOR_DB, 0.0)
}

/// Deterministic speech energy gate parameterized by `mic_sensitivity` (`0..=100`).
/// Higher sensitivity lowers the activation threshold (`0 => -18 dB`, `75 => -49.5 dB`, `100 => -60 dB`).
pub fn is_speech_active(rms_db: f64, mic_sensitivity: i32) -> bool {
    if !rms_db.is_finite() {
        return false;
    }
    let clamped_sens = mic_sensitivity.clamp(0, 100) as f64;
    let threshold_db = -18.0 - clamped_sens * 0.42;
    rms_db >= threshold_db
}

// ============================================================================
// Pure-Rust RFC 3533 / RFC 7845 Ogg/Opus Parser, CRC-32 & Writer
// ============================================================================

const OGG_CRC32_POLY: u32 = 0x04C1_1DB7;

const fn build_ogg_crc32_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut reg = (i as u32) << 24;
        let mut bit = 0;
        while bit < 8 {
            if (reg & 0x8000_0000) != 0 {
                reg = (reg << 1) ^ OGG_CRC32_POLY;
            } else {
                reg <<= 1;
            }
            bit += 1;
        }
        table[i] = reg;
        i += 1;
    }
    table
}

static OGG_CRC32_TABLE: [u32; 256] = build_ogg_crc32_table();

/// Direct (non-reflected) Ogg CRC-32 per RFC 3533 (`poly = 0x04C11DB7`, `init = 0`, `xorOut = 0`).
pub fn ogg_crc32(data: &[u8]) -> u32 {
    let mut crc = 0u32;
    for &byte in data {
        let idx = ((crc >> 24) as u8 ^ byte) as usize;
        crc = (crc << 8) ^ OGG_CRC32_TABLE[idx];
    }
    crc
}

fn ogg_crc32_with_zeroed_checksum(page_bytes: &[u8]) -> u32 {
    let mut crc = 0u32;
    for (idx, &byte) in page_bytes.iter().enumerate() {
        let effective = if (22..26).contains(&idx) { 0 } else { byte };
        let table_idx = ((crc >> 24) as u8 ^ effective) as usize;
        crc = (crc << 8) ^ OGG_CRC32_TABLE[table_idx];
    }
    crc
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OggPageHeader {
    pub version: u8,
    pub header_type: u8,
    pub granule_position: i64,
    pub serial_number: u32,
    pub page_sequence_number: u32,
    pub crc_checksum: u32,
    pub segment_table: Vec<u8>,
    pub payload_len: usize,
    pub total_page_len: usize,
}

impl OggPageHeader {
    pub const fn is_continuation(&self) -> bool {
        (self.header_type & OGG_FLAG_CONTINUATION) != 0
    }

    pub const fn is_bos(&self) -> bool {
        (self.header_type & OGG_FLAG_BOS) != 0
    }

    pub const fn is_eos(&self) -> bool {
        (self.header_type & OGG_FLAG_EOS) != 0
    }

    pub fn parse(bytes: &[u8]) -> Result<Self, AudioError> {
        if bytes.len() < 27 {
            return Err(AudioError::InvalidOggStream(
                "truncated Ogg page header".to_string(),
            ));
        }
        if bytes[0..4] != OGG_CAPTURE_PATTERN {
            return Err(AudioError::InvalidOggStream(
                "missing OggS capture pattern".to_string(),
            ));
        }
        let version = bytes[4];
        if version != 0 {
            return Err(AudioError::InvalidOggStream(format!(
                "unsupported Ogg stream structure version {version}"
            )));
        }
        let header_type = bytes[5];
        let granule_position = i64::from_le_bytes(bytes[6..14].try_into().unwrap());
        let serial_number = u32::from_le_bytes(bytes[14..18].try_into().unwrap());
        let page_sequence_number = u32::from_le_bytes(bytes[18..22].try_into().unwrap());
        let crc_checksum = u32::from_le_bytes(bytes[22..26].try_into().unwrap());
        let page_segments = usize::from(bytes[26]);

        let header_len = 27 + page_segments;
        if bytes.len() < header_len {
            return Err(AudioError::InvalidOggStream(
                "truncated Ogg segment table".to_string(),
            ));
        }
        let segment_table = bytes[27..header_len].to_vec();
        let payload_len: usize = segment_table.iter().map(|&s| usize::from(s)).sum();
        let total_page_len = header_len + payload_len;

        Ok(Self {
            version,
            header_type,
            granule_position,
            serial_number,
            page_sequence_number,
            crc_checksum,
            segment_table,
            payload_len,
            total_page_len,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OggPage {
    pub offset: u64,
    pub header: OggPageHeader,
    pub payload: Vec<u8>,
}

impl OggPage {
    /// Parses a complete Ogg page starting at `bytes[0]` and verifies its RFC 3533 CRC-32.
    pub fn parse_verified(bytes: &[u8], offset: u64) -> Result<Self, AudioError> {
        let header = OggPageHeader::parse(bytes)?;
        if bytes.len() < header.total_page_len {
            return Err(AudioError::InvalidOggStream(format!(
                "truncated Ogg page payload at offset {offset}"
            )));
        }
        let page_slice = &bytes[..header.total_page_len];
        let actual_crc = ogg_crc32_with_zeroed_checksum(page_slice);
        if actual_crc != header.crc_checksum {
            return Err(AudioError::InvalidOggStream(format!(
                "Ogg CRC-32 mismatch on page {} at offset {offset}: expected=0x{:08x}, actual=0x{:08x}",
                header.page_sequence_number, header.crc_checksum, actual_crc
            )));
        }
        let header_len = 27 + header.segment_table.len();
        let payload = page_slice[header_len..].to_vec();
        Ok(Self {
            offset,
            header,
            payload,
        })
    }

    /// Reads all consecutive verified Ogg pages from an in-memory buffer.
    pub fn read_all(data: &[u8]) -> Result<Vec<Self>, AudioError> {
        let mut pages = Vec::new();
        let mut offset = 0usize;
        while offset < data.len() {
            let page = Self::parse_verified(&data[offset..], offset as u64)?;
            offset += page.header.total_page_len;
            pages.push(page);
        }
        Ok(pages)
    }
}

/// RFC 7845 `OpusHead` identification header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpusHead {
    pub version: u8,
    pub channels: u8,
    pub pre_skip: u16,
    pub input_sample_rate_hz: u32,
    pub output_gain: i16,
    pub mapping_family: u8,
}

impl OpusHead {
    pub fn parse(packet: &[u8]) -> Result<Self, AudioError> {
        if packet.len() < 19 || &packet[0..8] != b"OpusHead" {
            return Err(AudioError::InvalidOggStream(
                "missing or truncated OpusHead packet".to_string(),
            ));
        }
        let version = packet[8];
        if version != 1 {
            return Err(AudioError::InvalidOggStream(format!(
                "unsupported OpusHead version {version}"
            )));
        }
        let channels = packet[9];
        if channels == 0 {
            return Err(AudioError::InvalidOggStream(
                "OpusHead channel count must be >= 1".to_string(),
            ));
        }
        let pre_skip = u16::from_le_bytes(packet[10..12].try_into().unwrap());
        let input_sample_rate_hz = u32::from_le_bytes(packet[12..16].try_into().unwrap());
        let output_gain = i16::from_le_bytes(packet[16..18].try_into().unwrap());
        let mapping_family = packet[18];
        Ok(Self {
            version,
            channels,
            pre_skip,
            input_sample_rate_hz,
            output_gain,
            mapping_family,
        })
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut buf = Vec::with_capacity(19);
        buf.extend_from_slice(b"OpusHead");
        buf.push(self.version);
        buf.push(self.channels);
        buf.extend_from_slice(&self.pre_skip.to_le_bytes());
        buf.extend_from_slice(&self.input_sample_rate_hz.to_le_bytes());
        buf.extend_from_slice(&self.output_gain.to_le_bytes());
        buf.push(self.mapping_family);
        buf
    }
}

/// RFC 7845 `OpusTags` comment header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpusTags {
    pub vendor: String,
    pub comments: Vec<String>,
}

impl OpusTags {
    pub fn parse(packet: &[u8]) -> Result<Self, AudioError> {
        if packet.len() < 16 || &packet[0..8] != b"OpusTags" {
            return Err(AudioError::InvalidOggStream(
                "missing or truncated OpusTags packet".to_string(),
            ));
        }
        let vendor_len = u32::from_le_bytes(packet[8..12].try_into().unwrap()) as usize;
        let vendor_end = 12usize
            .checked_add(vendor_len)
            .ok_or_else(|| AudioError::InvalidOggStream("OpusTags vendor overflow".to_string()))?;
        if packet.len() < vendor_end + 4 {
            return Err(AudioError::InvalidOggStream(
                "truncated OpusTags vendor or comment count".to_string(),
            ));
        }
        let vendor = std::str::from_utf8(&packet[12..vendor_end])
            .map_err(|_| AudioError::InvalidOggStream("non-UTF-8 OpusTags vendor".to_string()))?
            .to_string();
        let comment_count =
            u32::from_le_bytes(packet[vendor_end..vendor_end + 4].try_into().unwrap()) as usize;
        let mut cursor = vendor_end + 4;
        let max_possible_comments = (packet.len() - cursor) / 4;
        if comment_count > max_possible_comments {
            return Err(AudioError::InvalidOggStream(
                "OpusTags comment count exceeds packet length".to_string(),
            ));
        }
        let mut comments = Vec::with_capacity(comment_count.min(64));
        for _ in 0..comment_count {
            if packet.len() < cursor + 4 {
                return Err(AudioError::InvalidOggStream(
                    "truncated OpusTags comment length".to_string(),
                ));
            }
            let len = u32::from_le_bytes(packet[cursor..cursor + 4].try_into().unwrap()) as usize;
            cursor += 4;
            let end = cursor.checked_add(len).ok_or_else(|| {
                AudioError::InvalidOggStream("OpusTags comment overflow".to_string())
            })?;
            if packet.len() < end {
                return Err(AudioError::InvalidOggStream(
                    "truncated OpusTags comment body".to_string(),
                ));
            }
            let comment = std::str::from_utf8(&packet[cursor..end])
                .map_err(|_| {
                    AudioError::InvalidOggStream("non-UTF-8 OpusTags comment".to_string())
                })?
                .to_string();
            comments.push(comment);
            cursor = end;
        }
        Ok(Self { vendor, comments })
    }

    pub fn encode(&self) -> Vec<u8> {
        let vendor_bytes = self.vendor.as_bytes();
        let mut buf = Vec::with_capacity(16 + vendor_bytes.len());
        buf.extend_from_slice(b"OpusTags");
        buf.extend_from_slice(&(vendor_bytes.len() as u32).to_le_bytes());
        buf.extend_from_slice(vendor_bytes);
        buf.extend_from_slice(&(self.comments.len() as u32).to_le_bytes());
        for comment in &self.comments {
            let bytes = comment.as_bytes();
            buf.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            buf.extend_from_slice(bytes);
        }
        buf
    }
}

/// Encodes a single RFC 3533 Ogg page with valid lacing table and CRC-32.
pub fn encode_ogg_page(
    serial_number: u32,
    page_sequence_number: u32,
    granule_position: i64,
    header_type: u8,
    packets: &[&[u8]],
) -> Result<Vec<u8>, AudioError> {
    let mut lacing = Vec::new();
    let mut payload = Vec::new();
    for packet in packets {
        let mut remaining = packet.len();
        while remaining >= 255 {
            lacing.push(255u8);
            remaining -= 255;
        }
        lacing.push(remaining as u8);
        payload.extend_from_slice(packet);
    }
    if lacing.len() > 255 {
        return Err(AudioError::InvalidOggStream(
            "Ogg page exceeds 255 segments".to_string(),
        ));
    }

    let mut page = Vec::with_capacity(27 + lacing.len() + payload.len());
    page.extend_from_slice(&OGG_CAPTURE_PATTERN);
    page.push(0); // stream_structure_version
    page.push(header_type);
    page.extend_from_slice(&granule_position.to_le_bytes());
    page.extend_from_slice(&serial_number.to_le_bytes());
    page.extend_from_slice(&page_sequence_number.to_le_bytes());
    page.extend_from_slice(&0u32.to_le_bytes()); // CRC placeholder
    page.push(lacing.len() as u8);
    page.extend_from_slice(&lacing);
    page.extend_from_slice(&payload);

    let crc = ogg_crc32(&page);
    page[22..26].copy_from_slice(&crc.to_le_bytes());
    Ok(page)
}

// ============================================================================
// Bitrate-Interpolated Binary Seek Over Read + Seek (80 ms Pre-Roll, Zero Sidecar)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OggSeekResult {
    pub byte_offset: u64,
    pub page_granule_position: u64,
    pub effective_seek_ms: u64,
    pub pre_roll_target_ms: u64,
    pub clamped_target_ms: u64,
    pub duration_ms: u64,
    pub truncated_without_eos: bool,
    pub iterations: usize,
}

pub fn granule_to_ms(granule: u64, pre_skip: u16) -> u64 {
    let pcm_48k = u128::from(granule.saturating_sub(u64::from(pre_skip)));
    ((pcm_48k * 1000) / u128::from(OPUS_GRANULE_RATE_HZ)) as u64
}

pub fn ms_to_granule(ms: u64, pre_skip: u16) -> u64 {
    let samples = u128::from(pre_skip) + (u128::from(ms) * u128::from(OPUS_GRANULE_RATE_HZ)) / 1000;
    samples.min(u128::from(u64::MAX)) as u64
}

#[derive(Debug, Clone, Copy)]
struct PageMarker {
    offset: u64,
    total_len: u64,
    granule: u64,
    is_eos: bool,
}

fn read_range<R: Read + Seek>(
    reader: &mut R,
    offset: u64,
    len: usize,
) -> Result<Vec<u8>, AudioError> {
    reader.seek(SeekFrom::Start(offset))?;
    let mut buf = vec![0u8; len];
    let mut filled = 0usize;
    while filled < len {
        let n = reader.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(buf)
}

fn read_exact_page_at<R: Read + Seek>(
    reader: &mut R,
    offset: u64,
    file_len: u64,
) -> Result<OggPage, AudioError> {
    if file_len.saturating_sub(offset) < 27 {
        return Err(AudioError::InvalidOggStream(
            "unexpected EOF reading Ogg page header".to_string(),
        ));
    }
    let header_prefix = read_range(reader, offset, 27)?;
    if header_prefix.len() < 27 || header_prefix[0..4] != OGG_CAPTURE_PATTERN {
        return Err(AudioError::InvalidOggStream(format!(
            "missing OggS magic at offset {offset}"
        )));
    }
    let n_segs = usize::from(header_prefix[26]);
    let seg_header_len = 27 + n_segs;
    if file_len.saturating_sub(offset) < (seg_header_len as u64) {
        return Err(AudioError::InvalidOggStream(
            "unexpected EOF reading Ogg segment table".to_string(),
        ));
    }
    let header_bytes = read_range(reader, offset, seg_header_len)?;
    let header = OggPageHeader::parse(&header_bytes)?;
    if file_len.saturating_sub(offset) < (header.total_page_len as u64) {
        return Err(AudioError::InvalidOggStream(
            "unexpected EOF reading Ogg page payload".to_string(),
        ));
    }
    let full_page = read_range(reader, offset, header.total_page_len)?;
    OggPage::parse_verified(&full_page, offset)
}

/// Scans forward from `start_offset` (strictly `< stop_offset`) for the first verified
/// Ogg page matching `serial` with `granule_position >= 0`.
/// Bounded to `MAX_FORWARD_SCAN_BYTES` (4x max RFC 3533 page size) to prevent O(file_len) DoS.
fn find_next_valid_audio_page<R: Read + Seek>(
    reader: &mut R,
    start_offset: u64,
    stop_offset: u64,
    file_len: u64,
    serial: u32,
) -> Result<Option<PageMarker>, AudioError> {
    const WINDOW: usize = 65_536;
    const MAX_OGG_HEADER_BYTES: usize = 27 + 255;
    const MAX_FORWARD_SCAN_BYTES: u64 = 256 * 1024;
    let bounded_stop = stop_offset
        .min(file_len)
        .min(start_offset.saturating_add(MAX_FORWARD_SCAN_BYTES));
    let mut cursor = start_offset;
    'outer: while cursor < bounded_stop && file_len.saturating_sub(cursor) >= 27 {
        let max_read = ((file_len - cursor) as usize).min(WINDOW);
        let buf = read_range(reader, cursor, max_read)?;
        if buf.len() < 4 {
            break;
        }
        let scan_end = buf.len().saturating_sub(3);
        let mut i = 0usize;
        while i < scan_end {
            let abs_pos = cursor.saturating_add(i as u64);
            if abs_pos >= bounded_stop {
                return Ok(None);
            }
            if buf[i..i + 4] == OGG_CAPTURE_PATTERN {
                let verified = if buf.len() - i < MAX_OGG_HEADER_BYTES {
                    read_exact_page_at(reader, abs_pos, file_len)
                        .ok()
                        .filter(|p| p.header.serial_number == serial)
                } else if let Ok(header) = OggPageHeader::parse(&buf[i..])
                    && header.serial_number == serial
                    && abs_pos
                        .checked_add(header.total_page_len as u64)
                        .is_some_and(|end| end <= file_len)
                {
                    if i + header.total_page_len <= buf.len() {
                        OggPage::parse_verified(&buf[i..i + header.total_page_len], abs_pos).ok()
                    } else {
                        read_exact_page_at(reader, abs_pos, file_len).ok()
                    }
                } else {
                    None
                };

                if let Some(page) = verified {
                    if page.header.granule_position >= 0 {
                        return Ok(Some(PageMarker {
                            offset: abs_pos,
                            total_len: page.header.total_page_len as u64,
                            granule: page.header.granule_position as u64,
                            is_eos: page.header.is_eos(),
                        }));
                    }
                    // Valid page with granule == -1 (continuation): skip full page cleanly
                    let page_len = page.header.total_page_len;
                    if i + page_len <= buf.len() {
                        i += page_len;
                        continue;
                    }
                    cursor = abs_pos.saturating_add(page_len as u64);
                    continue 'outer;
                }
            }
            i += 1;
        }
        // Reached EOF without finding a page
        if buf.len() < WINDOW {
            break;
        }
        // Advance window with 3-byte overlap so an OggS pattern straddling chunk boundary isn't missed
        cursor = cursor.saturating_add((buf.len() - 3) as u64);
    }
    Ok(None)
}

/// Scans backward from `file_len` down to `min_offset` (bounded to 512 KiB tail scan)
/// to find the last complete, CRC-verified Ogg page, ignoring crash-truncated trailing bytes.
fn find_last_valid_audio_page<R: Read + Seek>(
    reader: &mut R,
    min_offset: u64,
    file_len: u64,
    serial: u32,
) -> Result<Option<PageMarker>, AudioError> {
    const MAX_OGG_HEADER_BYTES: usize = 27 + 255;
    const MAX_TAIL_SCAN_BYTES: u64 = 512 * 1024;
    let floor_offset = min_offset.max(file_len.saturating_sub(MAX_TAIL_SCAN_BYTES));
    let mut window_size = 65_536u64;
    let mut window_end = file_len;
    while window_end > floor_offset {
        let window_start = window_end.saturating_sub(window_size).max(floor_offset);
        let read_len = ((file_len - window_start) as usize).min(window_size as usize + 65_536);
        let buf = read_range(reader, window_start, read_len)?;
        let search_limit = (window_end - window_start) as usize;
        if buf.len() >= 4 && search_limit >= 4 {
            let max_i = search_limit.min(buf.len()).saturating_sub(4);
            for i in (0..=max_i).rev() {
                if buf[i..i + 4] == OGG_CAPTURE_PATTERN {
                    let abs_pos = window_start.saturating_add(i as u64);
                    if file_len.saturating_sub(abs_pos) < 27 {
                        continue;
                    }
                    let verified = if buf.len() - i < MAX_OGG_HEADER_BYTES {
                        read_exact_page_at(reader, abs_pos, file_len)
                            .ok()
                            .filter(|p| {
                                p.header.serial_number == serial && p.header.granule_position >= 0
                            })
                    } else if let Ok(header) = OggPageHeader::parse(&buf[i..])
                        && header.serial_number == serial
                        && header.granule_position >= 0
                        && abs_pos
                            .checked_add(header.total_page_len as u64)
                            .is_some_and(|end| end <= file_len)
                    {
                        if i + header.total_page_len <= buf.len() {
                            OggPage::parse_verified(&buf[i..i + header.total_page_len], abs_pos)
                                .ok()
                        } else {
                            read_exact_page_at(reader, abs_pos, file_len).ok()
                        }
                    } else {
                        None
                    };
                    if let Some(page) = verified {
                        return Ok(Some(PageMarker {
                            offset: abs_pos,
                            total_len: page.header.total_page_len as u64,
                            granule: page.header.granule_position as u64,
                            is_eos: page.header.is_eos(),
                        }));
                    }
                }
            }
        }
        if window_start == floor_offset {
            break;
        }
        window_end = window_start.saturating_add(3).min(file_len);
        window_size = (window_size * 2).min(MAX_TAIL_SCAN_BYTES);
    }
    Ok(None)
}

/// Performs bitrate-interpolated binary seek over any `Read + Seek` Ogg/Opus stream:
/// - Applies **80 ms seek pre-roll** clamped to `>= 0 ms`
/// - Clamps out-of-range seeks (`> duration_ms`) cleanly
/// - Converges in `<= 12` iterations without `.ogg.idx` sidecars
/// - Handles crash-truncated `.ogg` streams lacking an EOS page safely
pub fn seek_ogg_opus<R: Read + Seek>(
    reader: &mut R,
    requested_position_ms: u64,
) -> Result<OggSeekResult, AudioError> {
    let file_len = reader.seek(SeekFrom::End(0))?;
    if file_len < 27 {
        return Err(AudioError::InvalidOggStream(
            "Ogg/Opus stream shorter than 27 bytes".to_string(),
        ));
    }

    // 1. Parse BOS page (OpusHead)
    let bos_page = read_exact_page_at(reader, 0, file_len)?;
    if !bos_page.header.is_bos() {
        return Err(AudioError::InvalidOggStream(
            "first Ogg page does not carry BOS flag".to_string(),
        ));
    }
    let opus_head = OpusHead::parse(&bos_page.payload)?;
    let serial = bos_page.header.serial_number;
    let tags_offset = bos_page.header.total_page_len as u64;

    // 2. Parse OpusTags header (supporting bounded RFC 7845 multi-page continuation <= 256 KiB)
    const MAX_OPUS_TAGS_BYTES: usize = 256 * 1024;
    let tags_page = read_exact_page_at(reader, tags_offset, file_len)?;
    if tags_page.header.serial_number != serial {
        return Err(AudioError::InvalidOggStream(
            "OpusTags page serial mismatch".to_string(),
        ));
    }
    let mut tags_payload = tags_page.payload;
    let mut audio_start_offset = tags_offset.saturating_add(tags_page.header.total_page_len as u64);
    let mut tags_continues = tags_page.header.segment_table.last() == Some(&255);
    while tags_continues {
        let cont_page = read_exact_page_at(reader, audio_start_offset, file_len)?;
        if cont_page.header.serial_number != serial || !cont_page.header.is_continuation() {
            return Err(AudioError::InvalidOggStream(
                "invalid OpusTags continuation page".to_string(),
            ));
        }
        if tags_payload.len().saturating_add(cont_page.payload.len()) > MAX_OPUS_TAGS_BYTES {
            return Err(AudioError::InvalidOggStream(
                "OpusTags exceeds 256 KiB limit".to_string(),
            ));
        }
        tags_payload.extend_from_slice(&cont_page.payload);
        audio_start_offset =
            audio_start_offset.saturating_add(cont_page.header.total_page_len as u64);
        tags_continues = cont_page.header.segment_table.last() == Some(&255);
    }
    let _opus_tags = OpusTags::parse(&tags_payload)?;

    // 3. Locate first and last complete CRC-verified audio pages
    let first_audio =
        find_next_valid_audio_page(reader, audio_start_offset, file_len, file_len, serial)?
            .ok_or_else(|| {
                AudioError::InvalidOggStream("stream contains no complete audio pages".to_string())
            })?;
    let last_audio = find_last_valid_audio_page(reader, first_audio.offset, file_len, serial)?
        .unwrap_or(first_audio);

    let truncated_without_eos = !last_audio.is_eos;
    let duration_ms = granule_to_ms(last_audio.granule, opus_head.pre_skip);
    let clamped_target_ms = requested_position_ms.min(duration_ms);
    let pre_roll_target_ms = clamped_target_ms.saturating_sub(OGG_SEEK_PRE_ROLL_MS);
    let target_granule = ms_to_granule(pre_roll_target_ms, opus_head.pre_skip);

    if pre_roll_target_ms == 0
        || target_granule <= first_audio.granule
        || first_audio.offset >= last_audio.offset
    {
        return Ok(OggSeekResult {
            byte_offset: first_audio.offset,
            page_granule_position: first_audio.granule,
            effective_seek_ms: granule_to_ms(first_audio.granule, opus_head.pre_skip),
            pre_roll_target_ms,
            clamped_target_ms,
            duration_ms,
            truncated_without_eos,
            iterations: 0,
        });
    }

    let mut lo_byte = first_audio.offset;
    let mut lo_granule = first_audio.granule;
    let mut hi_byte = last_audio.offset;
    let mut hi_granule = last_audio.granule;
    let mut best_prior = first_audio;
    let mut iterations = 0usize;

    for iter in 1..=OGG_MAX_BISECTION_ITERATIONS {
        if hi_byte <= lo_byte || hi_granule <= lo_granule {
            break;
        }
        iterations = iter;

        let byte_span = hi_byte - lo_byte;
        if byte_span <= 8192 {
            // Bounded final linear snap to the exact closest prior page boundary
            let snap_stop = if hi_granule <= target_granule {
                hi_byte.saturating_add(1).min(file_len)
            } else {
                hi_byte
            };
            best_prior = linear_snap_prior_page(
                reader,
                best_prior,
                snap_stop,
                file_len,
                serial,
                target_granule,
            )?;
            break;
        }

        let granule_span = hi_granule - lo_granule;
        let target_delta = target_granule.saturating_sub(lo_granule).min(granule_span);
        let interp = lo_byte
            + ((u128::from(byte_span) * u128::from(target_delta)) / u128::from(granule_span))
                as u64;
        let mid = lo_byte + byte_span / 2;

        // Use bitrate interpolation early for O(log log N) speed, and blend to midpoint
        // on later iterations so skewed VBR streams are guaranteed to halve every step.
        let probe = if iter <= 8 {
            interp.clamp(lo_byte + 1, hi_byte - 1)
        } else {
            mid.clamp(lo_byte + 1, hi_byte - 1)
        };

        match find_next_valid_audio_page(reader, probe, hi_byte, file_len, serial)? {
            Some(page) => {
                if page.granule <= target_granule {
                    if page.granule >= best_prior.granule && page.offset >= best_prior.offset {
                        best_prior = page;
                    }
                    if page.granule == target_granule {
                        break;
                    }
                    let next_lo = page.offset.saturating_add(page.total_len).max(lo_byte + 1);
                    lo_byte = next_lo.min(hi_byte);
                    lo_granule = page.granule;
                } else {
                    hi_byte = page.offset;
                    hi_granule = page.granule;
                }
            }
            None => {
                // No page starts in [probe, hi_byte): bisect down to <= 8192 before linear snap
                if byte_span <= 8192 {
                    let snap_stop = if hi_granule <= target_granule {
                        hi_byte.saturating_add(1).min(file_len)
                    } else {
                        hi_byte
                    };
                    best_prior = linear_snap_prior_page(
                        reader,
                        best_prior,
                        snap_stop,
                        file_len,
                        serial,
                        target_granule,
                    )?;
                    break;
                }
                hi_byte = probe;
            }
        }
    }

    Ok(OggSeekResult {
        byte_offset: best_prior.offset,
        page_granule_position: best_prior.granule,
        effective_seek_ms: granule_to_ms(best_prior.granule, opus_head.pre_skip),
        pre_roll_target_ms,
        clamped_target_ms,
        duration_ms,
        truncated_without_eos,
        iterations,
    })
}

fn linear_snap_prior_page<R: Read + Seek>(
    reader: &mut R,
    mut best_prior: PageMarker,
    stop_offset: u64,
    file_len: u64,
    serial: u32,
    target_granule: u64,
) -> Result<PageMarker, AudioError> {
    let mut cursor = best_prior.offset.saturating_add(best_prior.total_len);
    let capped_stop = stop_offset.min(file_len);
    let mut steps = 0usize;
    while cursor < capped_stop && steps < 256 {
        steps += 1;
        let Some(page) = find_next_valid_audio_page(reader, cursor, capped_stop, file_len, serial)?
        else {
            break;
        };
        if page.granule <= target_granule {
            best_prior = page;
            cursor = page.offset.saturating_add(page.total_len).max(cursor + 1);
        } else {
            break;
        }
    }
    Ok(best_prior)
}

// ============================================================================
// Lecture-Keyed PlaybackEngine
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaybackSeekOutcome {
    pub lecture_id: String,
    pub position_ms: u64,
    pub pre_roll_ms: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone)]
pub struct PlaybackEngine {
    lecture_id: Option<String>,
    duration_ms: u64,
    position_ms: u64,
    is_playing: bool,
    speed: f64,
    available: bool,
}

impl Default for PlaybackEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl PlaybackEngine {
    pub fn new() -> Self {
        Self {
            lecture_id: None,
            duration_ms: 0,
            position_ms: 0,
            is_playing: false,
            speed: 1.0,
            available: false,
        }
    }

    pub fn current_lecture_id(&self) -> Option<&str> {
        self.lecture_id.as_deref()
    }

    pub fn set_active_availability(&mut self, available: bool) {
        if self.lecture_id.is_none() {
            self.available = available;
        }
    }

    /// Seeks to `position_ms` on `lecture_id` with 80 ms pre-roll clamped to `>= 0 ms`
    /// and bounded to `0..=duration_ms`.
    pub fn seek(
        &mut self,
        lecture_id: &str,
        duration_ms: u64,
        position_ms: u64,
    ) -> PlaybackSeekOutcome {
        let clamped_pos = if duration_ms > 0 {
            position_ms.min(duration_ms)
        } else {
            position_ms
        };
        let pre_roll_ms = clamped_pos.saturating_sub(OGG_SEEK_PRE_ROLL_MS);
        self.lecture_id = Some(lecture_id.to_string());
        self.duration_ms = duration_ms;
        self.position_ms = pre_roll_ms;
        self.is_playing = true;
        self.available = true;

        PlaybackSeekOutcome {
            lecture_id: lecture_id.to_string(),
            position_ms: clamped_pos,
            pre_roll_ms,
            duration_ms,
        }
    }

    /// Toggles playback for `lecture_id`. Passing `None` stops active playback.
    pub fn toggle_play_pause(&mut self, lecture_id: Option<&str>, duration_ms: Option<u64>) {
        match lecture_id.filter(|s| !s.trim().is_empty()) {
            None => self.stop(),
            Some(target_id) => {
                if self.lecture_id.as_deref() == Some(target_id) {
                    self.is_playing = !self.is_playing;
                    self.available = true;
                } else {
                    self.lecture_id = Some(target_id.to_string());
                    self.duration_ms = duration_ms.unwrap_or(0);
                    self.position_ms = 0;
                    self.is_playing = true;
                    self.available = true;
                }
            }
        }
    }

    /// Updates playback speed, rejecting `<= 0` or non-finite values and clamping to `0.5..=2.5`.
    pub fn set_speed(&mut self, lecture_id: Option<&str>, speed: f64) -> Result<f64, AudioError> {
        if !speed.is_finite() || speed <= 0.0 {
            return Err(AudioError::InvalidSpeed(speed));
        }
        let clamped = speed.clamp(MIN_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED);
        if let Some(id) = lecture_id.filter(|s| !s.trim().is_empty())
            && self.lecture_id.is_none()
        {
            self.lecture_id = Some(id.to_string());
        }
        self.speed = clamped;
        Ok(clamped)
    }

    pub fn stop(&mut self) {
        self.lecture_id = None;
        self.duration_ms = 0;
        self.position_ms = 0;
        self.is_playing = false;
        self.available = false;
    }

    pub fn projection(&self, fallback_available: bool) -> PlaybackProjection {
        PlaybackProjection {
            lecture_id: self.lecture_id.clone(),
            duration_ms: self.duration_ms,
            is_playing: self.is_playing,
            speed: self.speed,
            available: self.available || fallback_available,
        }
    }

    pub fn telemetry(&self) -> PlaybackTelemetryPayload {
        PlaybackTelemetryPayload {
            lecture_id: self.lecture_id.clone(),
            position_ms: self.position_ms,
            duration_ms: self.duration_ms,
            is_playing: self.is_playing,
            speed: self.speed,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    /// Synthesizes a valid RFC 7845 Ogg/Opus stream with `page_count` audio pages,
    /// each representing `page_duration_ms` (e.g. 200 ms = 10 Opus frames of 20 ms).
    fn build_synthetic_ogg_opus_stream(
        page_count: usize,
        page_duration_ms: u64,
        pre_skip: u16,
        include_eos: bool,
        variable_payload_sizes: bool,
    ) -> (Vec<u8>, Vec<(u64, u64)>) {
        let serial = 0x4B45_594C_u32;
        let head = OpusHead {
            version: 1,
            channels: 1,
            pre_skip,
            input_sample_rate_hz: 16_000,
            output_gain: 0,
            mapping_family: 0,
        };
        let tags = OpusTags {
            vendor: "Keyleaf".to_string(),
            comments: vec!["ENCODER=keyleaf-test".to_string()],
        };

        let mut stream = Vec::new();
        stream.extend_from_slice(
            &encode_ogg_page(serial, 0, 0, OGG_FLAG_BOS, &[&head.encode()]).unwrap(),
        );
        stream.extend_from_slice(&encode_ogg_page(serial, 1, 0, 0, &[&tags.encode()]).unwrap());

        let mut page_index = Vec::with_capacity(page_count);
        let samples_per_page = (page_duration_ms * OPUS_GRANULE_RATE_HZ) / 1000;
        let mut granule = u64::from(pre_skip);

        for i in 0..page_count {
            granule += samples_per_page;
            let offset = stream.len() as u64;
            let is_last = i + 1 == page_count;
            let flags = if is_last && include_eos {
                OGG_FLAG_EOS
            } else {
                0
            };
            let pkt_len = if variable_payload_sizes {
                // Strong VBR skew: tiny early pages, large late pages
                if i < page_count / 2 { 40 } else { 420 }
            } else {
                96
            };
            let pkt = vec![0xFC_u8; pkt_len];
            let page =
                encode_ogg_page(serial, (i + 2) as u32, granule as i64, flags, &[&pkt]).unwrap();
            stream.extend_from_slice(&page);
            page_index.push((offset, granule));
        }
        (stream, page_index)
    }

    #[test]
    fn ogg_parser_verifies_crc32_opus_head_and_opus_tags() {
        let (mut stream, _) = build_synthetic_ogg_opus_stream(5, 200, 312, true, false);
        let pages = OggPage::read_all(&stream).expect("parse all valid pages");
        assert_eq!(pages.len(), 7);
        assert!(pages[0].header.is_bos());
        assert!(pages[6].header.is_eos());

        let head = OpusHead::parse(&pages[0].payload).expect("parse OpusHead");
        assert_eq!(head.channels, 1);
        assert_eq!(head.pre_skip, 312);
        assert_eq!(head.input_sample_rate_hz, 16_000);

        let tags = OpusTags::parse(&pages[1].payload).expect("parse OpusTags");
        assert_eq!(tags.vendor, "Keyleaf");
        assert_eq!(tags.comments, vec!["ENCODER=keyleaf-test"]);

        // Corrupt a single payload byte and verify CRC-32 rejects the stream
        let last_idx = stream.len() - 1;
        stream[last_idx] ^= 0xFF;
        assert!(OggPage::read_all(&stream).is_err());
    }

    #[test]
    fn seek_ogg_opus_applies_80ms_preroll_clamping_and_converges_within_12_iterations() {
        // 300 pages * 200 ms = 60,000 ms (60 seconds), with strong VBR skew
        let (stream, page_index) = build_synthetic_ogg_opus_stream(300, 200, 312, true, true);
        let mut cursor = Cursor::new(stream);

        // Seek near 0 ms (30 ms -> pre-roll clamped to 0 ms)
        let near_zero = seek_ogg_opus(&mut cursor, 30).expect("seek near 0");
        assert_eq!(near_zero.pre_roll_target_ms, 0);
        assert_eq!(near_zero.byte_offset, page_index[0].0);
        assert!(near_zero.iterations <= OGG_MAX_BISECTION_ITERATIONS);
        assert!(!near_zero.truncated_without_eos);

        // Seek to middle (25,000 ms -> pre-roll target 24,920 ms -> closest prior page <= 24,920 ms is 24,800 ms)
        let mid = seek_ogg_opus(&mut cursor, 25_000).expect("seek mid");
        assert_eq!(mid.clamped_target_ms, 25_000);
        assert_eq!(mid.pre_roll_target_ms, 24_920);
        assert!(mid.effective_seek_ms <= mid.pre_roll_target_ms);
        assert_eq!(mid.effective_seek_ms, 24_800);
        assert!(mid.iterations <= OGG_MAX_BISECTION_ITERATIONS);
        assert!(
            page_index.iter().any(|(off, _)| *off == mid.byte_offset),
            "must land on an exact Ogg page boundary"
        );

        // Seek past durationMs (999,999 ms -> clamped to 60,000 ms -> pre-roll 59,920 ms -> page at 59,800 ms)
        let past_end = seek_ogg_opus(&mut cursor, 999_999).expect("seek past end");
        assert_eq!(past_end.duration_ms, 60_000);
        assert_eq!(past_end.clamped_target_ms, 60_000);
        assert_eq!(past_end.pre_roll_target_ms, 59_920);
        assert!(past_end.effective_seek_ms <= past_end.pre_roll_target_ms);
        assert!(past_end.iterations <= OGG_MAX_BISECTION_ITERATIONS);
    }

    #[test]
    fn seek_ogg_opus_handles_crash_truncated_stream_without_eos_or_infinite_loop() {
        // Build stream WITHOUT EOS flag and append half of a corrupted/truncated page
        let (mut stream, page_index) = build_synthetic_ogg_opus_stream(120, 200, 312, false, false);
        stream.extend_from_slice(b"OggS\x00\x00\x01\x02\x03truncated-crash-tail");
        let mut cursor = Cursor::new(stream);

        let res = seek_ogg_opus(&mut cursor, 50_000).expect("seek on crash-truncated ogg");
        assert!(res.truncated_without_eos);
        assert_eq!(res.duration_ms, 24_000);
        assert_eq!(res.clamped_target_ms, 24_000);
        assert_eq!(res.pre_roll_target_ms, 23_920);
        assert!(res.effective_seek_ms <= res.pre_roll_target_ms);
        assert!(res.iterations <= OGG_MAX_BISECTION_ITERATIONS);
        assert!(page_index.iter().any(|(off, _)| *off == res.byte_offset));
    }

    #[test]
    fn ogg_parser_and_seeker_reject_malformed_and_adversarial_inputs_without_panicking() {
        // Empty and non-Ogg streams
        assert!(seek_ogg_opus(&mut Cursor::new(Vec::<u8>::new()), 1_000).is_err());
        assert!(seek_ogg_opus(&mut Cursor::new(vec![0u8; 1024]), 1_000).is_err());

        // Malicious OpusTags claiming u32::MAX comments rejected in O(1) without OOM
        let mut bad_tags = Vec::new();
        bad_tags.extend_from_slice(b"OpusTags");
        bad_tags.extend_from_slice(&4u32.to_le_bytes());
        bad_tags.extend_from_slice(b"test");
        bad_tags.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(OpusTags::parse(&bad_tags).is_err());

        // Single audio page stream converges cleanly in 0 iterations
        let (single_stream, single_idx) = build_synthetic_ogg_opus_stream(1, 200, 312, true, false);
        let single_res =
            seek_ogg_opus(&mut Cursor::new(single_stream), 5_000).expect("single page");
        assert_eq!(single_res.byte_offset, single_idx[0].0);
        assert_eq!(single_res.iterations, 0);
    }

    #[test]
    fn seek_ogg_opus_finds_valid_audio_page_straddling_64kib_window_boundary() {
        let serial = 0x4B45_594C_u32;
        let pre_skip = 312u16;
        let head = OpusHead {
            version: 1,
            channels: 1,
            pre_skip,
            input_sample_rate_hz: 16_000,
            output_gain: 0,
            mapping_family: 0,
        };
        let tags = OpusTags {
            vendor: "Keyleaf".to_string(),
            comments: Vec::new(),
        };

        // Test both (a) header straddling Window 1 (16 bytes left < 27-byte header)
        // and (b) 4-byte "OggS" magic itself straddling Window 1 (2 bytes left < 4).
        for delta_from_window in [16usize, 2usize] {
            let mut stream = Vec::new();
            stream.extend_from_slice(
                &encode_ogg_page(serial, 0, 0, OGG_FLAG_BOS, &[&head.encode()]).unwrap(),
            );
            stream.extend_from_slice(&encode_ogg_page(serial, 1, 0, 0, &[&tags.encode()]).unwrap());

            let audio_start = stream.len();
            let target_offset = audio_start + 65_536 - delta_from_window;
            stream.resize(target_offset, 0x00);

            let pkt = vec![0xFC_u8; 96];
            let g1 = i64::from(pre_skip) + 9_600; // 200 ms
            let g2 = i64::from(pre_skip) + 19_200; // 400 ms
            stream.extend_from_slice(&encode_ogg_page(serial, 2, g1, 0, &[&pkt]).unwrap());
            stream
                .extend_from_slice(&encode_ogg_page(serial, 3, g2, OGG_FLAG_EOS, &[&pkt]).unwrap());

            let mut cursor = Cursor::new(stream);
            let res = seek_ogg_opus(&mut cursor, 50)
                .unwrap_or_else(|e| panic!("delta={delta_from_window} failed: {e}"));
            assert_eq!(res.byte_offset, target_offset as u64);
            assert_eq!(res.page_granule_position, g1 as u64);
        }
    }

    /// Helper to encode a raw Ogg page with explicit segment lacing (for multi-page continued packets).
    fn encode_raw_ogg_page(
        serial: u32,
        seq: u32,
        granule: i64,
        flags: u8,
        lacing: &[u8],
        payload: &[u8],
    ) -> Vec<u8> {
        let mut page = Vec::with_capacity(27 + lacing.len() + payload.len());
        page.extend_from_slice(&OGG_CAPTURE_PATTERN);
        page.push(0);
        page.push(flags);
        page.extend_from_slice(&granule.to_le_bytes());
        page.extend_from_slice(&serial.to_le_bytes());
        page.extend_from_slice(&seq.to_le_bytes());
        page.extend_from_slice(&0u32.to_le_bytes());
        page.push(lacing.len() as u8);
        page.extend_from_slice(lacing);
        page.extend_from_slice(payload);
        let crc = ogg_crc32(&page);
        page[22..26].copy_from_slice(&crc.to_le_bytes());
        page
    }

    #[test]
    fn seek_ogg_opus_handles_multipage_opus_tags_and_enforces_256kib_cap() {
        let serial = 0x4B45_594C_u32;
        let pre_skip = 312u16;
        let head = OpusHead {
            version: 1,
            channels: 1,
            pre_skip,
            input_sample_rate_hz: 16_000,
            output_gain: 0,
            mapping_family: 0,
        };

        // 1. Valid 2-page OpusTags continuation (page 1 = 255 bytes lacing [255], page 2 finishes packet)
        let tags = OpusTags {
            vendor: "Keyleaf".to_string(),
            comments: vec![format!("NOTE={}", "x".repeat(300))],
        };
        let tags_bytes = tags.encode();
        assert!(tags_bytes.len() > 255 && tags_bytes.len() < 510);
        let part1 = &tags_bytes[..255];
        let part2 = &tags_bytes[255..];

        let mut stream = Vec::new();
        stream.extend_from_slice(
            &encode_ogg_page(serial, 0, 0, OGG_FLAG_BOS, &[&head.encode()]).unwrap(),
        );
        stream.extend_from_slice(&encode_raw_ogg_page(serial, 1, -1, 0, &[255], part1));
        stream.extend_from_slice(&encode_raw_ogg_page(
            serial,
            2,
            0,
            OGG_FLAG_CONTINUATION,
            &[part2.len() as u8],
            part2,
        ));
        let first_audio_offset = stream.len() as u64;
        let pkt = vec![0xFC_u8; 96];
        let g1 = i64::from(pre_skip) + 9_600;
        stream.extend_from_slice(&encode_ogg_page(serial, 3, g1, OGG_FLAG_EOS, &[&pkt]).unwrap());

        let res = seek_ogg_opus(&mut Cursor::new(stream), 50).expect("multi-page OpusTags ok");
        assert_eq!(res.byte_offset, first_audio_offset);
        assert_eq!(res.page_granule_position, g1 as u64);

        // 2. Oversized multi-page OpusTags (> 256 KiB) rejected cleanly
        let mut oversized = Vec::new();
        oversized.extend_from_slice(
            &encode_ogg_page(serial, 0, 0, OGG_FLAG_BOS, &[&head.encode()]).unwrap(),
        );
        let full_lacing = [255u8; 255];
        let full_payload = vec![b'A'; 255 * 255]; // 65_025 bytes per page; 5 pages > 256 KiB
        oversized.extend_from_slice(&encode_raw_ogg_page(
            serial,
            1,
            -1,
            0,
            &full_lacing,
            &full_payload,
        ));
        for seq in 2..=5u32 {
            oversized.extend_from_slice(&encode_raw_ogg_page(
                serial,
                seq,
                -1,
                OGG_FLAG_CONTINUATION,
                &full_lacing,
                &full_payload,
            ));
        }
        assert!(matches!(
            seek_ogg_opus(&mut Cursor::new(oversized), 50),
            Err(AudioError::InvalidOggStream(_))
        ));
    }

    #[test]
    fn rms_db_speech_energy_and_playback_engine_bounds_are_deterministic() {
        assert_eq!(compute_rms_db(&[]), NOISE_FLOOR_DB);
        assert_eq!(compute_rms_db(&[0.0; 320]), NOISE_FLOOR_DB);
        let full_scale = compute_rms_db(&[1.0; 320]);
        assert!((full_scale - 0.0).abs() < 1e-6);
        let half_scale = compute_rms_db(&[0.5; 320]);
        assert!(half_scale < -5.9 && half_scale > -6.1);

        assert!(!is_speech_active(NOISE_FLOOR_DB, 75));
        assert!(is_speech_active(-20.0, 75));
        assert!(!is_speech_active(-25.0, 0));
        assert!(is_speech_active(-55.0, 100));

        let mut playback = PlaybackEngine::new();
        let outcome = playback.seek("l_1", 10_000, 50);
        assert_eq!(outcome.pre_roll_ms, 0);
        assert_eq!(playback.telemetry().position_ms, 0);
        assert!(playback.projection(false).is_playing);

        let mid_outcome = playback.seek("l_1", 10_000, 5_000);
        assert_eq!(mid_outcome.pre_roll_ms, 4_920);
        assert_eq!(playback.telemetry().position_ms, 4_920);

        assert!(playback.set_speed(Some("l_1"), 0.0).is_err());
        assert!(playback.set_speed(Some("l_1"), f64::NAN).is_err());
        assert_eq!(playback.set_speed(Some("l_1"), 0.25).unwrap(), 0.5);
        assert_eq!(playback.set_speed(Some("l_1"), 4.0).unwrap(), 2.5);
        assert_eq!(playback.set_speed(Some("l_1"), 1.5).unwrap(), 1.5);

        playback.toggle_play_pause(Some("l_1"), Some(10_000));
        assert!(!playback.projection(false).is_playing);
        playback.toggle_play_pause(None, None);
        assert_eq!(playback.current_lecture_id(), None);
    }
}
