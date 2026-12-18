export const OGG_CAPTURE_PATTERN = new Uint8Array([0x4f, 0x67, 0x67, 0x53]); // "OggS"
export const OGG_FLAG_CONTINUATION = 0x01;
export const OGG_FLAG_BOS = 0x02;
export const OGG_FLAG_EOS = 0x04;

export const OPUS_GRANULE_RATE_HZ = 48_000;
export const OPUS_DEFAULT_INPUT_SAMPLE_RATE_HZ = 16_000;
export const OPUS_DEFAULT_CHANNELS = 1;
export const OPUS_DEFAULT_PRE_SKIP = 312;
export const OPUS_DEFAULT_FRAME_DURATION_MS = 20;
export const OPUS_DEFAULT_FRAME_SAMPLES_48K = 960; // 20 ms at 48 kHz Opus granule clock
export const OPUS_DEFAULT_FLUSH_INTERVAL_MS = 1_000;
export const OPUS_DEFAULT_VENDOR = 'Keyleaf';

export const MAX_OGG_SEGMENTS_PER_PAGE = 255;
/** Max single-packet payload fitting in 255 Ogg lacing segments (254 * 255 + 254; 65,025 needs 256 segments). */
export const MAX_SINGLE_OGG_PAGE_PAYLOAD_BYTES = 254 * 255 + 254; // 65,024 bytes
export const DEFAULT_MAX_AUDIO_CHUNK_BYTES = 64 * 1024; // 64 KiB bounded chunk size
export const DEFAULT_MAX_AUDIO_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB matching R2 upload cap

const AUDIO_LECTURE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const OGG_CRC32_POLY = 0x04c11db7;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

// Precompute direct (MSB-first, non-reflected) RFC 3533 Ogg CRC-32 table matching desktop-core/src/audio.rs.
const OGG_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let reg = (i << 24) >>> 0;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((reg & 0x80000000) !== 0) {
        reg = (((reg << 1) ^ OGG_CRC32_POLY) >>> 0);
      } else {
        reg = (reg << 1) >>> 0;
      }
    }
    table[i] = reg;
  }
  return table;
})();

/**
 * Direct (non-reflected) RFC 3533 Ogg CRC-32 (`poly = 0x04c11db7`, `init = 0`, `xorOut = 0`).
 */
export function oggCrc32(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.byteLength; i += 1) {
    const idx = ((crc >>> 24) ^ data[i]!) & 0xff;
    crc = (((crc << 8) ^ OGG_CRC32_TABLE[idx]!) >>> 0);
  }
  return crc >>> 0;
}

function oggCrc32WithZeroedChecksum(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.byteLength; i += 1) {
    const byte = i >= 22 && i < 26 ? 0 : page[i]!;
    const idx = ((crc >>> 24) ^ byte) & 0xff;
    crc = (((crc << 8) ^ OGG_CRC32_TABLE[idx]!) >>> 0);
  }
  return crc >>> 0;
}

export interface OpusHeadOptions {
  channels?: 1 | 2;
  preSkip?: number;
  inputSampleRateHz?: number;
  outputGain?: number;
  mappingFamily?: number;
}

export interface ParsedOpusHead {
  version: number;
  channels: number;
  preSkip: number;
  inputSampleRateHz: number;
  outputGain: number;
  mappingFamily: number;
}

export interface ParsedOpusTags {
  vendor: string;
  comments: string[];
}

export interface ParsedOggPage {
  offset: number;
  version: number;
  headerType: number;
  isContinuation: boolean;
  isBos: boolean;
  isEos: boolean;
  granulePosition: bigint;
  serialNumber: number;
  pageSequenceNumber: number;
  crcChecksum: number;
  segmentTable: Uint8Array;
  payload: Uint8Array;
  totalPageLength: number;
}

export function buildOpusHead(options: OpusHeadOptions = {}): Uint8Array {
  const channels = options.channels ?? OPUS_DEFAULT_CHANNELS;
  const preSkip = options.preSkip ?? OPUS_DEFAULT_PRE_SKIP;
  const inputSampleRateHz = options.inputSampleRateHz ?? OPUS_DEFAULT_INPUT_SAMPLE_RATE_HZ;
  const outputGain = options.outputGain ?? 0;
  const mappingFamily = options.mappingFamily ?? 0;

  if (channels !== 1 && channels !== 2) {
    throw new RangeError(`OpusHead channels must be 1 or 2, got ${channels}`);
  }
  if (!Number.isInteger(preSkip) || preSkip < 0 || preSkip > 0xffff) {
    throw new RangeError(`OpusHead preSkip must be a uint16, got ${preSkip}`);
  }
  if (
    !Number.isInteger(inputSampleRateHz) ||
    inputSampleRateHz < 0 ||
    inputSampleRateHz > 0xffffffff
  ) {
    throw new RangeError(`OpusHead inputSampleRateHz must be a uint32, got ${inputSampleRateHz}`);
  }
  if (!Number.isInteger(outputGain) || outputGain < -32768 || outputGain > 32767) {
    throw new RangeError(`OpusHead outputGain must be an int16, got ${outputGain}`);
  }
  if (!Number.isInteger(mappingFamily) || mappingFamily !== 0) {
    throw new RangeError(`OpusHead mappingFamily must be 0 for mono/stereo RTP mapping`);
  }

  const out = new Uint8Array(19);
  const view = new DataView(out.buffer);
  out.set(TEXT_ENCODER.encode('OpusHead'), 0);
  out[8] = 1; // RFC 7845 version 1
  out[9] = channels;
  view.setUint16(10, preSkip, true);
  view.setUint32(12, inputSampleRateHz >>> 0, true);
  view.setInt16(16, outputGain, true);
  out[18] = mappingFamily;
  return out;
}

export function parseOpusHead(packet: Uint8Array): ParsedOpusHead {
  if (packet.byteLength < 19) {
    throw new Error('Truncated OpusHead packet');
  }
  const sig = TEXT_DECODER.decode(packet.subarray(0, 8));
  if (sig !== 'OpusHead') {
    throw new Error('Invalid OpusHead signature');
  }
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const version = packet[8]!;
  if (version !== 1) {
    throw new Error(`Unsupported OpusHead version ${version}`);
  }
  const channels = packet[9]!;
  if (channels < 1) {
    throw new Error('OpusHead channel count must be >= 1');
  }
  return {
    version,
    channels,
    preSkip: view.getUint16(10, true),
    inputSampleRateHz: view.getUint32(12, true),
    outputGain: view.getInt16(16, true),
    mappingFamily: packet[18]!,
  };
}

export function buildOpusTags(
  vendor: string = OPUS_DEFAULT_VENDOR,
  comments: readonly string[] = [],
): Uint8Array {
  const vendorBytes = TEXT_ENCODER.encode(vendor);
  const commentBuffers = comments.map((c) => TEXT_ENCODER.encode(c));
  let totalBytes = 8 + 4 + vendorBytes.byteLength + 4;
  for (const buf of commentBuffers) {
    totalBytes += 4 + buf.byteLength;
  }
  if (
    totalBytes > MAX_SINGLE_OGG_PAGE_PAYLOAD_BYTES ||
    segmentsRequiredForPacket(totalBytes) > MAX_OGG_SEGMENTS_PER_PAGE
  ) {
    throw new RangeError('OpusTags packet exceeds single Ogg page payload bound');
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let cursor = 0;
  out.set(TEXT_ENCODER.encode('OpusTags'), cursor);
  cursor += 8;
  view.setUint32(cursor, vendorBytes.byteLength >>> 0, true);
  cursor += 4;
  out.set(vendorBytes, cursor);
  cursor += vendorBytes.byteLength;
  view.setUint32(cursor, commentBuffers.length >>> 0, true);
  cursor += 4;
  for (const buf of commentBuffers) {
    view.setUint32(cursor, buf.byteLength >>> 0, true);
    cursor += 4;
    out.set(buf, cursor);
    cursor += buf.byteLength;
  }
  return out;
}

export function parseOpusTags(packet: Uint8Array): ParsedOpusTags {
  if (packet.byteLength < 16) {
    throw new Error('Truncated OpusTags packet');
  }
  const sig = TEXT_DECODER.decode(packet.subarray(0, 8));
  if (sig !== 'OpusTags') {
    throw new Error('Invalid OpusTags signature');
  }
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const vendorLen = view.getUint32(8, true);
  const vendorEnd = 12 + vendorLen;
  if (vendorEnd + 4 > packet.byteLength) {
    throw new Error('Truncated OpusTags vendor field');
  }
  const vendor = TEXT_DECODER.decode(packet.subarray(12, vendorEnd));
  const commentCount = view.getUint32(vendorEnd, true);
  let cursor = vendorEnd + 4;
  const maxPossibleComments = Math.floor((packet.byteLength - cursor) / 4);
  if (commentCount > maxPossibleComments) {
    throw new Error('OpusTags comment count exceeds packet bounds');
  }
  const comments: string[] = [];
  for (let i = 0; i < commentCount; i += 1) {
    if (cursor + 4 > packet.byteLength) {
      throw new Error('Truncated OpusTags comment length');
    }
    const len = view.getUint32(cursor, true);
    cursor += 4;
    if (cursor + len > packet.byteLength) {
      throw new Error('Truncated OpusTags comment body');
    }
    comments.push(TEXT_DECODER.decode(packet.subarray(cursor, cursor + len)));
    cursor += len;
  }
  return { vendor, comments };
}

export interface EncodeOggPageParams {
  serialNumber: number;
  pageSequenceNumber: number;
  granulePosition: bigint | number;
  headerType: number;
  packets: readonly Uint8Array[];
}

function segmentsRequiredForPacket(byteLength: number): number {
  return Math.floor(byteLength / 255) + 1;
}

export function encodeOggPage(params: EncodeOggPageParams): Uint8Array {
  const granule =
    typeof params.granulePosition === 'bigint'
      ? params.granulePosition
      : BigInt(Math.trunc(params.granulePosition));

  const lacing: number[] = [];
  let payloadTotal = 0;
  for (const packet of params.packets) {
    let remaining = packet.byteLength;
    while (remaining >= 255) {
      lacing.push(255);
      remaining -= 255;
    }
    lacing.push(remaining);
    payloadTotal += packet.byteLength;
  }

  if (lacing.length > MAX_OGG_SEGMENTS_PER_PAGE) {
    throw new RangeError(`Ogg page exceeds ${MAX_OGG_SEGMENTS_PER_PAGE} segments (${lacing.length})`);
  }

  const pageLen = 27 + lacing.length + payloadTotal;
  const page = new Uint8Array(pageLen);
  const view = new DataView(page.buffer);

  page.set(OGG_CAPTURE_PATTERN, 0);
  page[4] = 0x00; // stream_structure_version
  page[5] = params.headerType & 0xff;
  view.setBigInt64(6, granule, true);
  view.setUint32(14, params.serialNumber >>> 0, true);
  view.setUint32(18, params.pageSequenceNumber >>> 0, true);
  view.setUint32(22, 0, true); // CRC placeholder
  page[26] = lacing.length & 0xff;

  let cursor = 27;
  for (let i = 0; i < lacing.length; i += 1) {
    page[cursor] = lacing[i]!;
    cursor += 1;
  }
  for (const packet of params.packets) {
    page.set(packet, cursor);
    cursor += packet.byteLength;
  }

  const crc = oggCrc32(page);
  view.setUint32(22, crc, true);
  return page;
}

export function verifyOggPageCrc(page: Uint8Array): boolean {
  if (page.byteLength < 27) return false;
  if (
    page[0] !== 0x4f ||
    page[1] !== 0x67 ||
    page[2] !== 0x67 ||
    page[3] !== 0x53 ||
    page[4] !== 0x00
  ) {
    return false;
  }
  const nSegs = page[26]!;
  const headerLen = 27 + nSegs;
  if (page.byteLength < headerLen) return false;
  let payloadLen = 0;
  for (let i = 0; i < nSegs; i += 1) {
    payloadLen += page[27 + i]!;
  }
  const totalLen = headerLen + payloadLen;
  if (page.byteLength < totalLen) return false;
  const view = new DataView(page.buffer, page.byteOffset, totalLen);
  const storedCrc = view.getUint32(22, true);
  const actualCrc = oggCrc32WithZeroedChecksum(page.subarray(0, totalLen));
  return storedCrc === actualCrc;
}

export function parseOggPages(stream: Uint8Array): ParsedOggPage[] {
  const pages: ParsedOggPage[] = [];
  let offset = 0;

  while (offset < stream.byteLength) {
    if (stream.byteLength - offset < 27) {
      throw new Error(`Truncated Ogg page header at offset ${offset}`);
    }
    if (
      stream[offset] !== 0x4f ||
      stream[offset + 1] !== 0x67 ||
      stream[offset + 2] !== 0x67 ||
      stream[offset + 3] !== 0x53
    ) {
      throw new Error(`Missing OggS capture pattern at offset ${offset}`);
    }
    const version = stream[offset + 4]!;
    if (version !== 0) {
      throw new Error(`Unsupported Ogg stream version ${version} at offset ${offset}`);
    }
    const nSegs = stream[offset + 26]!;
    const headerLen = 27 + nSegs;
    if (stream.byteLength - offset < headerLen) {
      throw new Error(`Truncated Ogg segment table at offset ${offset}`);
    }
    let payloadLen = 0;
    for (let i = 0; i < nSegs; i += 1) {
      payloadLen += stream[offset + 27 + i]!;
    }
    const totalPageLength = headerLen + payloadLen;
    if (stream.byteLength - offset < totalPageLength) {
      throw new Error(`Truncated Ogg page payload at offset ${offset}`);
    }
    const slice = stream.subarray(offset, offset + totalPageLength);
    if (!verifyOggPageCrc(slice)) {
      throw new Error(`Ogg CRC-32 mismatch at offset ${offset}`);
    }

    const view = new DataView(slice.buffer, slice.byteOffset, totalPageLength);
    const headerType = slice[5]!;
    pages.push({
      offset,
      version,
      headerType,
      isContinuation: (headerType & OGG_FLAG_CONTINUATION) !== 0,
      isBos: (headerType & OGG_FLAG_BOS) !== 0,
      isEos: (headerType & OGG_FLAG_EOS) !== 0,
      granulePosition: view.getBigInt64(6, true),
      serialNumber: view.getUint32(14, true),
      pageSequenceNumber: view.getUint32(18, true),
      crcChecksum: view.getUint32(22, true),
      segmentTable: slice.slice(27, headerLen),
      payload: slice.slice(headerLen, totalPageLength),
      totalPageLength,
    });
    offset += totalPageLength;
  }

  return pages;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!;
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function generateDefaultSerial(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0]! >>> 0;
  }
  return 0x4b45594c; // "KEYL"
}

export interface OggOpusMuxerOptions {
  serialNumber?: number;
  channels?: 1 | 2;
  preSkip?: number;
  inputSampleRateHz?: number;
  outputGain?: number;
  vendor?: string;
  comments?: readonly string[];
  /** Flush cadence in milliseconds (default 1000 ms = 48,000 Opus granules). */
  flushIntervalMs?: number;
}

/**
 * Pure TypeScript RFC 7845 Ogg/Opus streaming container muxer.
 * Frames 20 ms (960-granule at 48 kHz) Opus packets into CRC-32-verified Ogg pages,
 * flushes incrementally on a 1 s cadence, and terminates cleanly with an EOS page.
 */
export class OggOpusMuxer {
  readonly serialNumber: number;
  readonly channels: 1 | 2;
  readonly preSkip: number;
  readonly inputSampleRateHz: number;
  readonly flushIntervalSamples48k: number;

  private readonly opusHeadPacket: Uint8Array;
  private readonly opusTagsPacket: Uint8Array;
  private pageSequenceNumber = 0;
  private granulePosition: bigint;
  private headersEmitted = false;
  private finalized = false;

  private pendingPackets: Uint8Array[] = [];
  private pendingLacingSegments = 0;
  private pendingSamples48k = 0;

  constructor(options: OggOpusMuxerOptions = {}) {
    this.serialNumber = (options.serialNumber ?? generateDefaultSerial()) >>> 0;
    this.channels = options.channels ?? OPUS_DEFAULT_CHANNELS;
    this.preSkip = options.preSkip ?? OPUS_DEFAULT_PRE_SKIP;
    this.inputSampleRateHz = options.inputSampleRateHz ?? OPUS_DEFAULT_INPUT_SAMPLE_RATE_HZ;

    const flushMs = options.flushIntervalMs ?? OPUS_DEFAULT_FLUSH_INTERVAL_MS;
    if (!Number.isFinite(flushMs) || flushMs <= 0) {
      throw new RangeError(`flushIntervalMs must be positive, got ${flushMs}`);
    }
    this.flushIntervalSamples48k = Math.max(
      OPUS_DEFAULT_FRAME_SAMPLES_48K,
      Math.round((flushMs * OPUS_GRANULE_RATE_HZ) / 1000),
    );

    this.opusHeadPacket = buildOpusHead({
      channels: this.channels,
      preSkip: this.preSkip,
      inputSampleRateHz: this.inputSampleRateHz,
      outputGain: options.outputGain ?? 0,
      mappingFamily: 0,
    });
    this.opusTagsPacket = buildOpusTags(
      options.vendor ?? OPUS_DEFAULT_VENDOR,
      options.comments ?? [],
    );
    this.granulePosition = BigInt(this.preSkip);
  }

  getGranulePosition(): bigint {
    return this.granulePosition;
  }

  getDurationMs(): number {
    const audioSamples = this.granulePosition - BigInt(this.preSkip);
    if (audioSamples <= 0n) return 0;
    return Number((audioSamples * 1000n) / BigInt(OPUS_GRANULE_RATE_HZ));
  }

  getPageSequenceNumber(): number {
    return this.pageSequenceNumber;
  }

  isFinalized(): boolean {
    return this.finalized;
  }

  /**
   * Emits the BOS `OpusHead` page and `OpusTags` page once at the start of the stream.
   */
  takeHeaderPages(): Uint8Array {
    if (this.headersEmitted) {
      return new Uint8Array(0);
    }
    this.headersEmitted = true;
    const bosPage = encodeOggPage({
      serialNumber: this.serialNumber,
      pageSequenceNumber: this.pageSequenceNumber++,
      granulePosition: 0n,
      headerType: OGG_FLAG_BOS,
      packets: [this.opusHeadPacket],
    });
    const tagsPage = encodeOggPage({
      serialNumber: this.serialNumber,
      pageSequenceNumber: this.pageSequenceNumber++,
      granulePosition: 0n,
      headerType: 0x00,
      packets: [this.opusTagsPacket],
    });
    return concatBytes([bosPage, tagsPage]);
  }

  /**
   * Appends one encoded Opus packet (default 20 ms = 960 granules at 48 kHz).
   * Returns one or more complete Ogg pages when the 1 s flush cadence or 255-segment page cap is reached,
   * or `null` while buffering inside the current 1 s window.
   */
  pushPacket(
    opusPacket: Uint8Array,
    frameSamples48k: number = OPUS_DEFAULT_FRAME_SAMPLES_48K,
  ): Uint8Array | null {
    if (this.finalized) {
      throw new Error('Cannot push Opus packets to a finalized OggOpusMuxer');
    }
    if (opusPacket.byteLength === 0) {
      throw new RangeError('Opus packet must not be empty');
    }
    const segsNeeded = segmentsRequiredForPacket(opusPacket.byteLength);
    if (segsNeeded > MAX_OGG_SEGMENTS_PER_PAGE) {
      throw new RangeError(
        `Opus packet too large for a single Ogg page (${opusPacket.byteLength} bytes)`,
      );
    }
    if (!Number.isSafeInteger(frameSamples48k) || frameSamples48k <= 0) {
      throw new RangeError(`frameSamples48k must be a positive integer, got ${frameSamples48k}`);
    }

    const emitted: Uint8Array[] = [];

    // Flush before adding if this packet would overflow the RFC 3533 255-segment page table.
    if (
      this.pendingPackets.length > 0 &&
      this.pendingLacingSegments + segsNeeded > MAX_OGG_SEGMENTS_PER_PAGE
    ) {
      const page = this.flushPendingPage(false);
      if (page) emitted.push(page);
    }

    // Copy packet bytes defensively so caller-reused WASM scratch buffers cannot mutate queued packets.
    const copy = new Uint8Array(opusPacket.byteLength);
    copy.set(opusPacket);
    this.pendingPackets.push(copy);
    this.pendingLacingSegments += segsNeeded;
    this.pendingSamples48k += frameSamples48k;
    this.granulePosition += BigInt(frameSamples48k);

    if (this.pendingSamples48k >= this.flushIntervalSamples48k) {
      const page = this.flushPendingPage(false);
      if (page) emitted.push(page);
    }

    return emitted.length > 0 ? concatBytes(emitted) : null;
  }

  /**
   * Flushes any currently buffered Opus packets as an Ogg page without terminating the stream.
   */
  flush(): Uint8Array | null {
    if (this.finalized || this.pendingPackets.length === 0) {
      return null;
    }
    return this.flushPendingPage(false);
  }

  /**
   * Flushes any remaining packets and writes the RFC 3533 EOS page. Idempotent.
   */
  finalize(): Uint8Array {
    if (this.finalized) {
      return new Uint8Array(0);
    }
    this.finalized = true;
    const parts: Uint8Array[] = [];
    if (!this.headersEmitted) {
      parts.push(this.takeHeaderPages());
    }
    if (this.pendingPackets.length > 0) {
      const eosPage = this.flushPendingPage(true);
      if (eosPage) parts.push(eosPage);
    } else {
      parts.push(
        encodeOggPage({
          serialNumber: this.serialNumber,
          pageSequenceNumber: this.pageSequenceNumber++,
          granulePosition: this.granulePosition,
          headerType: OGG_FLAG_EOS,
          packets: [],
        }),
      );
    }
    return concatBytes(parts);
  }

  private flushPendingPage(isEos: boolean): Uint8Array | null {
    if (this.pendingPackets.length === 0) {
      return null;
    }
    const parts: Uint8Array[] = [];
    if (!this.headersEmitted) {
      parts.push(this.takeHeaderPages());
    }
    const page = encodeOggPage({
      serialNumber: this.serialNumber,
      pageSequenceNumber: this.pageSequenceNumber++,
      granulePosition: this.granulePosition,
      headerType: isEos ? OGG_FLAG_EOS : 0x00,
      packets: this.pendingPackets,
    });
    this.pendingPackets = [];
    this.pendingLacingSegments = 0;
    this.pendingSamples48k = 0;
    parts.push(page);
    return concatBytes(parts);
  }
}

// ─── Pluggable WASM libopus v1.5.2 Encoder Seam ──────────────────────────────

export interface OpusEncoderConfig {
  sampleRateHz: number;
  channels: 1 | 2;
  bitrateBps: number;
  frameDurationMs: number;
  application: 'voip' | 'audio';
  dtx: boolean;
}

export const DEFAULT_OPUS_ENCODER_CONFIG: Readonly<OpusEncoderConfig> = Object.freeze({
  sampleRateHz: OPUS_DEFAULT_INPUT_SAMPLE_RATE_HZ,
  channels: OPUS_DEFAULT_CHANNELS,
  bitrateBps: 22_000,
  frameDurationMs: OPUS_DEFAULT_FRAME_DURATION_MS,
  application: 'voip',
  dtx: false,
});

export interface OpusEncoderPort {
  readonly preSkipSamples48k: number;
  readonly inputSampleRateHz: number;
  readonly channels: 1 | 2;
  /** Encodes a single 20 ms PCM frame (320 samples at 16 kHz mono) into an Opus packet. */
  encodeFrame(pcmFrame: Float32Array | Int16Array): Uint8Array;
  flush?(): readonly Uint8Array[];
  dispose(): void;
}

// ─── Bounded Incremental AudioChunkSink (OPFS Primary -> IDB Fallback) ───────

export type AudioChunkSinkBackend = 'opfs' | 'indexeddb';

export interface AudioChunkSinkStats {
  backend: AudioChunkSinkBackend;
  lectureId: string;
  chunkCount: number;
  totalBytes: number;
  finalized: boolean;
}

export interface AudioChunkSink {
  readonly backend: AudioChunkSinkBackend;
  readonly lectureId: string;
  readonly maxChunkBytes: number;
  readonly maxTotalBytes: number;
  appendChunk(chunk: Uint8Array): Promise<void>;
  flush(): Promise<void>;
  finalize(): Promise<AudioChunkSinkStats>;
  readChunkRange(startByte: number, endByteExclusive: number): Promise<Uint8Array>;
  getTotalBytes(): Promise<number>;
  abort(): Promise<void>;
}

export function validateAudioLectureId(lectureId: string): string {
  if (typeof lectureId !== 'string' || !AUDIO_LECTURE_ID_REGEX.test(lectureId)) {
    throw new Error('Invalid lecture identifier for audio storage');
  }
  return lectureId;
}

function validateSinkBounds(maxChunkBytes: number, maxTotalBytes: number): void {
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 256) {
    throw new RangeError(`maxChunkBytes must be an integer >= 256, got ${maxChunkBytes}`);
  }
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < maxChunkBytes) {
    throw new RangeError(`maxTotalBytes must be >= maxChunkBytes, got ${maxTotalBytes}`);
  }
}

export interface OpfsSyncAccessHandleLike {
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
  getSize(): number;
  truncate?(newSize: number): void;
}

export interface OpfsWritableFileStreamLike {
  write(data: Uint8Array | { type: 'write'; position?: number; data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

export interface OpfsFileHandleLike {
  createSyncAccessHandle?(): Promise<OpfsSyncAccessHandleLike>;
  createWritable?(options?: { keepExistingData?: boolean }): Promise<OpfsWritableFileStreamLike>;
  getFile?(): Promise<{ slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> }; size: number }>;
}

export interface OpfsDirectoryHandleLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry?(name: string): Promise<void>;
}

export interface OpfsAudioChunkSinkOptions {
  lectureId: string;
  directory: OpfsDirectoryHandleLike;
  maxChunkBytes?: number;
  maxTotalBytes?: number;
}

/**
 * OPFS incremental append sink for Ogg/Opus recordings.
 * Writes bounded slices sequentially to `<lectureId>.ogg` without buffering the whole recording in RAM.
 */
export class OpfsAudioChunkSink implements AudioChunkSink {
  readonly backend: AudioChunkSinkBackend = 'opfs';
  readonly lectureId: string;
  readonly maxChunkBytes: number;
  readonly maxTotalBytes: number;

  private readonly directory: OpfsDirectoryHandleLike;
  private readonly fileName: string;
  private readonly fileHandle: OpfsFileHandleLike;
  private syncHandle: OpfsSyncAccessHandleLike | null;
  private writable: OpfsWritableFileStreamLike | null;
  private totalBytes = 0;
  private chunkCount = 0;
  private finalized = false;
  private aborted = false;

  private constructor(
    lectureId: string,
    fileName: string,
    directory: OpfsDirectoryHandleLike,
    fileHandle: OpfsFileHandleLike,
    syncHandle: OpfsSyncAccessHandleLike | null,
    writable: OpfsWritableFileStreamLike | null,
    maxChunkBytes: number,
    maxTotalBytes: number,
  ) {
    this.lectureId = lectureId;
    this.fileName = fileName;
    this.directory = directory;
    this.fileHandle = fileHandle;
    this.syncHandle = syncHandle;
    this.writable = writable;
    this.maxChunkBytes = maxChunkBytes;
    this.maxTotalBytes = maxTotalBytes;
  }

  static async open(options: OpfsAudioChunkSinkOptions): Promise<OpfsAudioChunkSink> {
    const lectureId = validateAudioLectureId(options.lectureId);
    const maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_AUDIO_CHUNK_BYTES;
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_AUDIO_TOTAL_BYTES;
    validateSinkBounds(maxChunkBytes, maxTotalBytes);

    const fileName = `${lectureId}.ogg`;
    const fileHandle = await options.directory.getFileHandle(fileName, { create: true });

    let syncHandle: OpfsSyncAccessHandleLike | null = null;
    let writable: OpfsWritableFileStreamLike | null = null;

    if (typeof fileHandle.createSyncAccessHandle === 'function') {
      syncHandle = await fileHandle.createSyncAccessHandle();
      try {
        syncHandle.truncate?.(0);
      } catch (err) {
        try {
          syncHandle.close();
        } catch {
          // Ignore close error while propagating truncate failure
        }
        throw err;
      }
    } else if (typeof fileHandle.createWritable === 'function') {
      writable = await fileHandle.createWritable({ keepExistingData: false });
    } else {
      throw new Error('OPFS file handle does not support sync access or writable streams');
    }

    return new OpfsAudioChunkSink(
      lectureId,
      fileName,
      options.directory,
      fileHandle,
      syncHandle,
      writable,
      maxChunkBytes,
      maxTotalBytes,
    );
  }

  async appendChunk(chunk: Uint8Array): Promise<void> {
    if (this.finalized || this.aborted) {
      throw new Error('Cannot append audio chunk to a closed sink');
    }
    if (chunk.byteLength === 0) return;
    if (this.totalBytes + chunk.byteLength > this.maxTotalBytes) {
      throw new RangeError('Recording exceeds maximum allowed storage size');
    }

    let offset = 0;
    while (offset < chunk.byteLength) {
      const end = Math.min(offset + this.maxChunkBytes, chunk.byteLength);
      const slice = chunk.subarray(offset, end);
      if (this.syncHandle) {
        const written = this.syncHandle.write(slice, { at: this.totalBytes });
        if (written !== slice.byteLength) {
          throw new Error(`Short OPFS write (${written}/${slice.byteLength})`);
        }
      } else if (this.writable) {
        await this.writable.write({
          type: 'write',
          position: this.totalBytes,
          data: slice.slice(),
        });
      }
      this.totalBytes += slice.byteLength;
      this.chunkCount += 1;
      offset = end;
    }
  }

  async flush(): Promise<void> {
    if (this.aborted) return;
    this.syncHandle?.flush();
  }

  async finalize(): Promise<AudioChunkSinkStats> {
    if (!this.finalized && !this.aborted) {
      this.finalized = true;
      if (this.syncHandle) {
        try {
          this.syncHandle.flush();
        } finally {
          this.syncHandle.close();
          this.syncHandle = null;
        }
      }
      if (this.writable) {
        const stream = this.writable;
        this.writable = null;
        await stream.close();
      }
    }
    return {
      backend: this.backend,
      lectureId: this.lectureId,
      chunkCount: this.chunkCount,
      totalBytes: this.totalBytes,
      finalized: this.finalized,
    };
  }

  async readChunkRange(startByte: number, endByteExclusive: number): Promise<Uint8Array> {
    if (!Number.isFinite(startByte) || !Number.isFinite(endByteExclusive)) {
      throw new RangeError('readChunkRange bounds must be finite numbers');
    }
    const start = Math.max(0, Math.min(this.totalBytes, Math.trunc(startByte)));
    const end = Math.max(start, Math.min(this.totalBytes, Math.trunc(endByteExclusive)));
    const len = end - start;
    if (len <= 0) return new Uint8Array(0);

    if (this.syncHandle) {
      const out = new Uint8Array(len);
      const readBytes = this.syncHandle.read(out, { at: start });
      return readBytes === len ? out : out.subarray(0, readBytes);
    }
    if (typeof this.fileHandle.getFile === 'function') {
      const file = await this.fileHandle.getFile();
      const buf = await file.slice(start, end).arrayBuffer();
      return new Uint8Array(buf);
    }
    if (typeof this.fileHandle.createSyncAccessHandle === 'function') {
      const handle = await this.fileHandle.createSyncAccessHandle();
      try {
        const out = new Uint8Array(len);
        const readBytes = handle.read(out, { at: start });
        return readBytes === len ? out : out.subarray(0, readBytes);
      } finally {
        handle.close();
      }
    }
    throw new Error('OPFS file handle does not support ranged reads');
  }

  async getTotalBytes(): Promise<number> {
    return this.totalBytes;
  }

  async abort(): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    if (this.syncHandle) {
      try {
        this.syncHandle.close();
      } finally {
        this.syncHandle = null;
      }
    }
    if (this.writable) {
      const stream = this.writable;
      this.writable = null;
      await (stream.abort ? stream.abort() : stream.close()).catch(() => undefined);
    }
    await this.directory.removeEntry?.(this.fileName).catch(() => undefined);
    this.totalBytes = 0;
    this.chunkCount = 0;
  }
}

export interface StoredAudioChunkRecord {
  lectureId: string;
  seq: number;
  startByte: number;
  bytes: Uint8Array;
}

export interface IndexedDbAudioChunkStore {
  putChunk(record: StoredAudioChunkRecord): Promise<void>;
  getChunk(lectureId: string, seq: number): Promise<StoredAudioChunkRecord | null>;
  deleteLecture(lectureId: string): Promise<void>;
}

const IDB_AUDIO_CHUNKS_DB = 'keyleaf_pwa_audio_chunks_v1';
const IDB_AUDIO_CHUNKS_STORE = 'audio_chunks';

/**
 * Browser IndexedDB chunk store persisting bounded Ogg/Opus chunks keyed by `[lectureId, seq]`.
 */
export class BrowserIndexedDbAudioChunkStore implements IndexedDbAudioChunkStore {
  private readonly dbName: string;

  constructor(dbName: string = IDB_AUDIO_CHUNKS_DB) {
    this.dbName = dbName;
  }

  private openDb(): Promise<IDBDatabase> {
    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('IndexedDB is unavailable in this environment'));
    }
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_AUDIO_CHUNKS_STORE)) {
          const store = db.createObjectStore(IDB_AUDIO_CHUNKS_STORE, {
            keyPath: ['lectureId', 'seq'],
          });
          store.createIndex('by_lecture', 'lectureId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB audio store'));
    });
  }

  async putChunk(record: StoredAudioChunkRecord): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        try {
          db.close();
        } catch {
          // Ignore close errors during teardown
        }
        if (err !== undefined) {
          reject(err);
        } else {
          resolve();
        }
      };

      try {
        const tx = db.transaction(IDB_AUDIO_CHUNKS_STORE, 'readwrite');
        tx.oncomplete = () => finish();
        tx.onerror = () => finish(tx.error ?? new Error('Failed to persist IndexedDB audio chunk'));
        tx.onabort = () =>
          finish(tx.error ?? new Error('IndexedDB audio chunk transaction aborted'));
        const req = tx.objectStore(IDB_AUDIO_CHUNKS_STORE).put({
          lectureId: record.lectureId,
          seq: record.seq,
          startByte: record.startByte,
          bytes: record.bytes.slice(),
        });
        req.onerror = () => finish(req.error ?? new Error('Failed to persist IndexedDB audio chunk'));
      } catch (err) {
        finish(err);
      }
    });
  }

  async getChunk(lectureId: string, seq: number): Promise<StoredAudioChunkRecord | null> {
    const db = await this.openDb();
    return new Promise<StoredAudioChunkRecord | null>((resolve, reject) => {
      let settled = false;
      let loaded: StoredAudioChunkRecord | null = null;
      const finishResolve = (value: StoredAudioChunkRecord | null) => {
        if (settled) return;
        settled = true;
        try {
          db.close();
        } catch {
          // Ignore close errors during teardown
        }
        resolve(value);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        try {
          db.close();
        } catch {
          // Ignore close errors during teardown
        }
        reject(err);
      };

      try {
        const tx = db.transaction(IDB_AUDIO_CHUNKS_STORE, 'readonly');
        tx.oncomplete = () => finishResolve(loaded);
        tx.onerror = () =>
          finishReject(tx.error ?? new Error('Failed to read IndexedDB audio chunk'));
        tx.onabort = () =>
          finishReject(tx.error ?? new Error('IndexedDB audio read transaction aborted'));
        const req = tx.objectStore(IDB_AUDIO_CHUNKS_STORE).get([lectureId, seq]);
        req.onsuccess = () => {
          const res = req.result as StoredAudioChunkRecord | undefined;
          if (res && res.bytes instanceof Uint8Array) {
            loaded = {
              lectureId: res.lectureId,
              seq: res.seq,
              startByte: res.startByte,
              bytes: res.bytes,
            };
          } else {
            loaded = null;
          }
          // If the mock/runtime doesn't fire tx.oncomplete on readonly gets without explicit listeners,
          // keep resolution tied to tx.oncomplete when present, or resolve immediately if already completed.
        };
        req.onerror = () =>
          finishReject(req.error ?? new Error('Failed to read IndexedDB audio chunk'));
      } catch (err) {
        finishReject(err);
      }
    });
  }

  async deleteLecture(lectureId: string): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        try {
          db.close();
        } catch {
          // Ignore close errors during teardown
        }
        if (err !== undefined) {
          reject(err);
        } else {
          resolve();
        }
      };

      try {
        const tx = db.transaction(IDB_AUDIO_CHUNKS_STORE, 'readwrite');
        tx.oncomplete = () => finish();
        tx.onerror = () =>
          finish(tx.error ?? new Error('Failed to delete IndexedDB audio chunks'));
        tx.onabort = () =>
          finish(tx.error ?? new Error('IndexedDB audio delete transaction aborted'));
        const store = tx.objectStore(IDB_AUDIO_CHUNKS_STORE);
        const index = store.index('by_lecture');
        const cursorReq = index.openKeyCursor(IDBKeyRange.only(lectureId));
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor) {
            store.delete(cursor.primaryKey);
            cursor.continue();
          }
        };
        cursorReq.onerror = () =>
          finish(cursorReq.error ?? new Error('Failed to delete IndexedDB audio chunks'));
      } catch (err) {
        finish(err);
      }
    });
  }
}

export interface IndexedDbAudioChunkSinkOptions {
  lectureId: string;
  store?: IndexedDbAudioChunkStore;
  maxChunkBytes?: number;
  maxTotalBytes?: number;
}

interface ChunkIndexEntry {
  seq: number;
  startByte: number;
  byteLength: number;
}

/**
 * Chunked IndexedDB fallback sink (for Safari Private Mode or locked OPFS).
 * Strictly caps every stored chunk to `<= maxChunkBytes` and never buffers the entire recording in RAM.
 */
export class IndexedDbAudioChunkSink implements AudioChunkSink {
  readonly backend: AudioChunkSinkBackend = 'indexeddb';
  readonly lectureId: string;
  readonly maxChunkBytes: number;
  readonly maxTotalBytes: number;

  private readonly store: IndexedDbAudioChunkStore;
  private readonly index: ChunkIndexEntry[] = [];
  private totalBytes = 0;
  private finalized = false;
  private aborted = false;

  constructor(options: IndexedDbAudioChunkSinkOptions) {
    this.lectureId = validateAudioLectureId(options.lectureId);
    this.maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_AUDIO_CHUNK_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_AUDIO_TOTAL_BYTES;
    validateSinkBounds(this.maxChunkBytes, this.maxTotalBytes);
    this.store = options.store ?? new BrowserIndexedDbAudioChunkStore();
  }

  async appendChunk(chunk: Uint8Array): Promise<void> {
    if (this.finalized || this.aborted) {
      throw new Error('Cannot append audio chunk to a closed sink');
    }
    if (chunk.byteLength === 0) return;
    if (this.totalBytes + chunk.byteLength > this.maxTotalBytes) {
      throw new RangeError('Recording exceeds maximum allowed storage size');
    }

    let offset = 0;
    while (offset < chunk.byteLength) {
      const end = Math.min(offset + this.maxChunkBytes, chunk.byteLength);
      const piece = chunk.slice(offset, end);
      const seq = this.index.length;
      const startByte = this.totalBytes;
      await this.store.putChunk({
        lectureId: this.lectureId,
        seq,
        startByte,
        bytes: piece,
      });
      this.index.push({ seq, startByte, byteLength: piece.byteLength });
      this.totalBytes += piece.byteLength;
      offset = end;
    }
  }

  async flush(): Promise<void> {
    // Each IndexedDB chunk write commits immediately in its own bounded transaction.
  }

  async finalize(): Promise<AudioChunkSinkStats> {
    if (!this.aborted) {
      this.finalized = true;
    }
    return {
      backend: this.backend,
      lectureId: this.lectureId,
      chunkCount: this.index.length,
      totalBytes: this.totalBytes,
      finalized: this.finalized,
    };
  }

  async readChunkRange(startByte: number, endByteExclusive: number): Promise<Uint8Array> {
    if (!Number.isFinite(startByte) || !Number.isFinite(endByteExclusive)) {
      throw new RangeError('readChunkRange bounds must be finite numbers');
    }
    const start = Math.max(0, Math.min(this.totalBytes, Math.trunc(startByte)));
    const end = Math.max(start, Math.min(this.totalBytes, Math.trunc(endByteExclusive)));
    const len = end - start;
    if (len <= 0) return new Uint8Array(0);

    const out = new Uint8Array(len);
    let writeOffset = 0;

    for (const entry of this.index) {
      const entryEnd = entry.startByte + entry.byteLength;
      if (entryEnd <= start) continue;
      if (entry.startByte >= end) break;

      const record = await this.store.getChunk(this.lectureId, entry.seq);
      if (!record) {
        throw new Error(`Missing audio chunk #${entry.seq}`);
      }
      const localStart = Math.max(0, start - entry.startByte);
      const localEnd = Math.min(entry.byteLength, end - entry.startByte);
      const slice = record.bytes.subarray(localStart, localEnd);
      out.set(slice, writeOffset);
      writeOffset += slice.byteLength;
    }

    return writeOffset === len ? out : out.subarray(0, writeOffset);
  }

  async getTotalBytes(): Promise<number> {
    return this.totalBytes;
  }

  async abort(): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    this.index.length = 0;
    this.totalBytes = 0;
    await this.store.deleteLecture(this.lectureId).catch(() => undefined);
  }
}

export interface CreateAudioChunkSinkOptions {
  lectureId: string;
  resolveOpfsDirectory?: () => Promise<OpfsDirectoryHandleLike | null>;
  idbStore?: IndexedDbAudioChunkStore;
  maxChunkBytes?: number;
  maxTotalBytes?: number;
  onFallback?: (reason: unknown) => void;
}

async function resolveBrowserOpfsDirectory(): Promise<OpfsDirectoryHandleLike | null> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.getDirectory !== 'function'
  ) {
    return null;
  }
  const dir = await navigator.storage.getDirectory();
  return dir as unknown as OpfsDirectoryHandleLike;
}

/**
 * Opens OPFS primary chunk sink and automatically falls back to chunked IndexedDB
 * when OPFS is unavailable or throws (e.g., Safari Private Mode / SecurityError).
 */
export async function createAudioChunkSink(
  options: CreateAudioChunkSinkOptions,
): Promise<AudioChunkSink> {
  const lectureId = validateAudioLectureId(options.lectureId);
  const maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_AUDIO_CHUNK_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_AUDIO_TOTAL_BYTES;
  validateSinkBounds(maxChunkBytes, maxTotalBytes);

  const resolver = options.resolveOpfsDirectory ?? resolveBrowserOpfsDirectory;
  try {
    const dir = await resolver();
    if (dir) {
      return await OpfsAudioChunkSink.open({
        lectureId,
        directory: dir,
        maxChunkBytes,
        maxTotalBytes,
      });
    }
  } catch (err) {
    options.onFallback?.(err);
  }

  return new IndexedDbAudioChunkSink({
    lectureId,
    store: options.idbStore,
    maxChunkBytes,
    maxTotalBytes,
  });
}

// ─── Incremental OpusEncoderPort + OggOpusMuxer + AudioChunkSink Writer ─────

export interface OggOpusStreamWriterOptions {
  encoder: OpusEncoderPort;
  sink: AudioChunkSink;
  serialNumber?: number;
  vendor?: string;
  comments?: readonly string[];
  flushIntervalMs?: number;
}

export class OggOpusStreamWriter {
  private readonly encoder: OpusEncoderPort;
  private readonly muxer: OggOpusMuxer;
  private readonly sink: AudioChunkSink;
  private finalized = false;

  constructor(options: OggOpusStreamWriterOptions) {
    this.encoder = options.encoder;
    this.sink = options.sink;
    this.muxer = new OggOpusMuxer({
      serialNumber: options.serialNumber,
      channels: options.encoder.channels,
      preSkip: options.encoder.preSkipSamples48k,
      inputSampleRateHz: options.encoder.inputSampleRateHz,
      vendor: options.vendor,
      comments: options.comments,
      flushIntervalMs: options.flushIntervalMs,
    });
  }

  async writePcmFrame(
    pcmFrame: Float32Array | Int16Array,
    frameSamples48k: number = OPUS_DEFAULT_FRAME_SAMPLES_48K,
  ): Promise<void> {
    if (this.finalized) {
      throw new Error('Cannot write PCM frames to a finalized OggOpusStreamWriter');
    }
    const packet = this.encoder.encodeFrame(pcmFrame);
    if (packet.byteLength === 0) return;
    const flushed = this.muxer.pushPacket(packet, frameSamples48k);
    if (flushed && flushed.byteLength > 0) {
      await this.sink.appendChunk(flushed);
      await this.sink.flush();
    }
  }

  async finalize(): Promise<AudioChunkSinkStats> {
    if (this.finalized) {
      return this.sink.finalize();
    }
    this.finalized = true;
    try {
      const trailingPackets = this.encoder.flush?.() ?? [];
      for (const pkt of trailingPackets) {
        if (pkt.byteLength > 0) {
          const flushed = this.muxer.pushPacket(pkt, OPUS_DEFAULT_FRAME_SAMPLES_48K);
          if (flushed && flushed.byteLength > 0) {
            await this.sink.appendChunk(flushed);
          }
        }
      }
      const eosBytes = this.muxer.finalize();
      if (eosBytes.byteLength > 0) {
        await this.sink.appendChunk(eosBytes);
      }
      return await this.sink.finalize();
    } finally {
      this.encoder.dispose();
    }
  }

  getDurationMs(): number {
    return this.muxer.getDurationMs();
  }
}
