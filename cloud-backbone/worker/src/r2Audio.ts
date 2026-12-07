import {
  CloudApiError,
  ENTITY_ID_REGEX,
  normalizeUuid,
  readLimitedBytes,
  USER_ERROR_MESSAGES,
  type R2BucketLike,
  type R2GetOptions,
  type R2ObjectBodyLike,
  type R2ObjectLike,
  type R2PutOptions,
} from './types';

export const DEFAULT_MAX_AUDIO_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MIN_OGG_PAGE_HEADER_BYTES = 28; // RFC 3533 / RFC 7845 minimal Ogg page header

// RFC 3533 / RFC 7845 capture pattern "OggS" + stream_structure_version 0x00
const OGG_CAPTURE_PATTERN = [0x4f, 0x67, 0x67, 0x53] as const;
const OPUS_HEAD_SIGNATURE = [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64] as const;

const ALLOWED_AUDIO_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'audio/ogg',
  'application/ogg',
  'application/octet-stream',
]);

export interface ParsedByteRange {
  start: number;
  end: number;
  length: number;
}

export interface AudioUploadOptions {
  maxBytes?: number;
}

export interface AudioUploadMetadata {
  lectureId: string;
  sizeBytes: number;
  sha256Hex: string;
  contentType: 'audio/ogg';
  hasOpusHead: boolean;
}

/**
 * Validates raw lectureId path segment BEFORE URL decoding to prevent traversal,
 * null-byte, or encoded-slash smuggling attacks.
 */
export function validateLectureIdSegment(rawLectureId: string): string {
  if (typeof rawLectureId !== 'string' || rawLectureId.length === 0 || rawLectureId.length > 128) {
    throw new CloudApiError(400, 'INVALID_LECTURE_ID');
  }
  const lower = rawLectureId.toLowerCase();
  if (
    lower.includes('..') ||
    lower.includes('/') ||
    lower.includes('\\') ||
    lower.includes('\0') ||
    lower.includes('%2e') ||
    lower.includes('%2f') ||
    lower.includes('%5c') ||
    lower.includes('%00') ||
    lower.includes('%')
  ) {
    throw new CloudApiError(400, 'INVALID_LECTURE_ID');
  }
  if (!ENTITY_ID_REGEX.test(rawLectureId)) {
    throw new CloudApiError(400, 'INVALID_LECTURE_ID');
  }
  return rawLectureId;
}

/**
 * Builds a strictly tenant-isolated R2 object key derived exclusively from the verified
 * JWT subject UUID and regex-validated lectureId.
 */
export function buildTenantAudioKey(userId: string, rawLectureId: string): string {
  const uid = normalizeUuid(userId);
  const lectureId = validateLectureIdSegment(rawLectureId);
  return `audio/${uid}/${lectureId}.ogg`;
}

/**
 * Validates RFC 7845 / RFC 3533 Ogg page framing (`OggS` magic + version 0 + segment table bounds).
 */
export function validateOggMagicBytes(bytes: Uint8Array): { valid: boolean; hasOpusHead: boolean } {
  if (bytes.byteLength < MIN_OGG_PAGE_HEADER_BYTES) {
    return { valid: false, hasOpusHead: false };
  }
  for (let i = 0; i < OGG_CAPTURE_PATTERN.length; i += 1) {
    if (bytes[i] !== OGG_CAPTURE_PATTERN[i]) {
      return { valid: false, hasOpusHead: false };
    }
  }
  // stream_structure_version MUST be 0 per RFC 3533 §6
  if (bytes[4] !== 0x00) {
    return { valid: false, hasOpusHead: false };
  }
  const pageSegments = bytes[26]!;
  const payloadOffset = 27 + pageSegments;
  if (bytes.byteLength < payloadOffset) {
    return { valid: false, hasOpusHead: false };
  }

  let hasOpusHead = false;
  if (bytes.byteLength >= payloadOffset + OPUS_HEAD_SIGNATURE.length) {
    hasOpusHead = true;
    for (let i = 0; i < OPUS_HEAD_SIGNATURE.length; i += 1) {
      if (bytes[payloadOffset + i] !== OPUS_HEAD_SIGNATURE[i]) {
        hasOpusHead = false;
        break;
      }
    }
  }

  return { valid: true, hasOpusHead };
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.byteLength; i += 1) {
    hex += view[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Parses a single RFC 9110 `Range: bytes=...` header safely.
 * Multi-range headers and out-of-bounds ranges return null (-> 416 Range Not Satisfiable).
 */
export function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number,
): ParsedByteRange | null {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    return null;
  }
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) {
    return null;
  }
  const startRaw = match[1] ?? '';
  const endRaw = match[2] ?? '';
  if (startRaw === '' && endRaw === '') {
    return null;
  }

  if (startRaw === '') {
    // Suffix byte range: bytes=-<suffixLength>
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return null;
    }
    const clampedLength = Math.min(suffix, totalSize);
    const start = totalSize - clampedLength;
    const end = totalSize - 1;
    return { start, end, length: clampedLength };
  }

  const start = Number.parseInt(startRaw, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return null;
  }

  if (endRaw === '') {
    const end = totalSize - 1;
    return { start, end, length: end - start + 1 };
  }

  const requestedEnd = Number.parseInt(endRaw, 10);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return null;
  }
  const end = Math.min(requestedEnd, totalSize - 1);
  return { start, end, length: end - start + 1 };
}

function validateUploadContentType(contentTypeHeader: string | null): void {
  if (!contentTypeHeader) {
    return;
  }
  const baseType = contentTypeHeader.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!ALLOWED_AUDIO_CONTENT_TYPES.has(baseType)) {
    throw new CloudApiError(415, 'INVALID_AUDIO_FORMAT');
  }
}

export async function handleR2AudioUpload(
  request: Request,
  bucket: R2BucketLike,
  userId: string,
  rawLectureId: string,
  options: AudioUploadOptions = {},
): Promise<Response> {
  const uid = normalizeUuid(userId);
  const lectureId = validateLectureIdSegment(rawLectureId);
  const key = buildTenantAudioKey(uid, lectureId);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_AUDIO_UPLOAD_BYTES;

  validateUploadContentType(request.headers.get('content-type'));

  const bytes = await readLimitedBytes(request, maxBytes, 'AUDIO_TOO_LARGE');
  const magic = validateOggMagicBytes(bytes);
  if (!magic.valid) {
    throw new CloudApiError(400, 'INVALID_AUDIO_FORMAT');
  }

  const sha256Hex = await computeSha256Hex(bytes);

  await bucket.put(key, bytes, {
    httpMetadata: {
      contentType: 'audio/ogg',
      cacheControl: 'private, no-store',
    },
    customMetadata: {
      userId: uid,
      lectureId,
      sha256Hex,
      hasOpusHead: magic.hasOpusHead ? '1' : '0',
    },
  });

  const metadata: AudioUploadMetadata = {
    lectureId,
    sizeBytes: bytes.byteLength,
    sha256Hex,
    contentType: 'audio/ogg',
    hasOpusHead: magic.hasOpusHead,
  };

  return new Response(JSON.stringify(metadata), {
    status: 201,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function handleR2AudioDownload(
  request: Request,
  bucket: R2BucketLike,
  userId: string,
  rawLectureId: string,
): Promise<Response> {
  const uid = normalizeUuid(userId);
  const lectureId = validateLectureIdSegment(rawLectureId);
  const key = buildTenantAudioKey(uid, lectureId);

  const head = await bucket.head(key);
  if (!head) {
    throw new CloudApiError(404, 'AUDIO_NOT_FOUND');
  }

  const rangeHeader = request.headers.get('range');
  if (rangeHeader !== null) {
    const parsedRange = parseSingleByteRange(rangeHeader, head.size);
    if (!parsedRange) {
      return new Response(
        JSON.stringify({
          error: {
            code: 'AUDIO_RANGE_INVALID',
            userMessage: USER_ERROR_MESSAGES.AUDIO_RANGE_INVALID,
          },
        }),
        {
          status: 416,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes */${head.size}`,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }

    const partial = await bucket.get(key, {
      range: { offset: parsedRange.start, length: parsedRange.length },
    });
    if (!partial) {
      throw new CloudApiError(404, 'AUDIO_NOT_FOUND');
    }

    return new Response(partial.body, {
      status: 206,
      headers: {
        'Content-Type': 'audio/ogg',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${head.size}`,
        'Content-Length': String(parsedRange.length),
        ETag: partial.etag,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const full = await bucket.get(key);
  if (!full) {
    throw new CloudApiError(404, 'AUDIO_NOT_FOUND');
  }

  return new Response(full.body, {
    status: 200,
    headers: {
      'Content-Type': 'audio/ogg',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(full.size),
      ETag: full.etag,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

interface StoredR2Entry {
  bytes: Uint8Array;
  etag: string;
  httpMetadata?: R2PutOptions['httpMetadata'];
  customMetadata?: Record<string, string>;
}

async function toBytes(
  value: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  if (value instanceof Uint8Array) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(value);
    return copy;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if (chunk) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * Deterministic in-memory R2Bucket implementation for unit and router tests.
 */
export class InMemoryR2Bucket implements R2BucketLike {
  private readonly store = new Map<string, StoredR2Entry>();

  async put(
    key: string,
    value: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>,
    options?: R2PutOptions,
  ): Promise<R2ObjectLike> {
    const bytes = await toBytes(value);
    const sha = await computeSha256Hex(bytes);
    const etag = `"${sha.slice(0, 32)}"`;
    this.store.set(key, {
      bytes,
      etag,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata ? { ...options.customMetadata } : undefined,
    });
    return {
      key,
      size: bytes.byteLength,
      etag,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata ? { ...options.customMetadata } : undefined,
    };
  }

  async head(key: string): Promise<R2ObjectLike | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata ? { ...entry.customMetadata } : undefined,
    };
  }

  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBodyLike | null> {
    const entry = this.store.get(key);
    if (!entry) return null;

    let slice = entry.bytes;
    if (options?.range) {
      const { offset, length, suffix } = options.range;
      if (suffix !== undefined) {
        const start = Math.max(0, entry.bytes.byteLength - suffix);
        slice = entry.bytes.subarray(start);
      } else {
        const start = offset ?? 0;
        const end = length !== undefined ? Math.min(entry.bytes.byteLength, start + length) : entry.bytes.byteLength;
        slice = entry.bytes.subarray(start, end);
      }
    }

    const copied = new Uint8Array(slice.byteLength);
    copied.set(slice);

    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata ? { ...entry.customMetadata } : undefined,
      body: bytesToReadableStream(copied),
      async arrayBuffer() {
        return copied.buffer.slice(copied.byteOffset, copied.byteOffset + copied.byteLength);
      },
    };
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  listKeys(): string[] {
    return [...this.store.keys()].sort();
  }
}
