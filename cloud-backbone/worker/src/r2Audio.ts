import {
  bytesToHex,
  CloudApiError,
  ENTITY_ID_REGEX,
  normalizeUuid,
  readLimitedBytes,
  USER_ERROR_MESSAGES,
  type AudioObjectRecord,
  type R2BucketLike,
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

interface ParsedByteRange {
  start: number;
  end: number;
  length: number;
}

interface AudioUploadOptions {
  maxBytes?: number;
  durationMs?: number;
  nowMs?: number;
  onUploaded?: (record: AudioObjectRecord) => Promise<void>;
  checkStorageQuota?: (incomingBytes: number, existingR2Bytes: number) => Promise<void>;
}

interface AudioDeleteOptions {
  onDeleted?: (userId: string, lectureId: string) => Promise<void>;
}

interface AudioUploadMetadata {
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
 * Validates a canonical R2 audio object key (`audio/<uuid>/<lectureId>.ogg`).
 */
export function isValidCanonicalAudioKey(r2Key: string): boolean {
  const match =
    /^audio\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.ogg$/.exec(
      r2Key,
    );
  return match !== null;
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
  return bytesToHex(new Uint8Array(digest));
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

function requireR2Bucket(bucket: R2BucketLike | undefined): R2BucketLike {
  if (!bucket) {
    throw new CloudApiError(503, 'STORAGE_UNAVAILABLE');
  }
  return bucket;
}

export async function handleR2AudioUpload(
  request: Request,
  bucket: R2BucketLike | undefined,
  userId: string,
  rawLectureId: string,
  options: AudioUploadOptions = {},
): Promise<Response> {
  const activeBucket = requireR2Bucket(bucket);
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

  const existingHead = await activeBucket.head(key);
  if (options.checkStorageQuota) {
    await options.checkStorageQuota(bytes.byteLength, existingHead?.size ?? 0);
  }

  const sha256Hex = await computeSha256Hex(bytes);

  await activeBucket.put(key, bytes, {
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

  const nowMs = options.nowMs ?? Date.now();
  if (options.onUploaded) {
    try {
      await options.onUploaded({
        userId: uid,
        lectureId,
        r2Key: key,
        sizeBytes: bytes.byteLength,
        sha256Hex,
        durationMs: Math.max(0, Math.floor(options.durationMs ?? 0)),
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    } catch (err) {
      if (!existingHead) {
        await activeBucket.delete(key).catch(() => undefined);
      }
      throw err;
    }
  }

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
  bucket: R2BucketLike | undefined,
  userId: string,
  rawLectureId: string,
): Promise<Response> {
  const activeBucket = requireR2Bucket(bucket);
  const uid = normalizeUuid(userId);
  const lectureId = validateLectureIdSegment(rawLectureId);
  const key = buildTenantAudioKey(uid, lectureId);

  const head = await activeBucket.head(key);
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

    const partial = await activeBucket.get(key, {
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

  const full = await activeBucket.get(key);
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

export async function handleR2AudioDelete(
  bucket: R2BucketLike | undefined,
  userId: string,
  rawLectureId: string,
  options: AudioDeleteOptions = {},
): Promise<Response> {
  const activeBucket = requireR2Bucket(bucket);
  const uid = normalizeUuid(userId);
  const lectureId = validateLectureIdSegment(rawLectureId);
  const key = buildTenantAudioKey(uid, lectureId);

  const head = await activeBucket.head(key);
  if (!head) {
    throw new CloudApiError(404, 'AUDIO_NOT_FOUND');
  }

  await activeBucket.delete(key);
  if (options.onDeleted) {
    await options.onDeleted(uid, lectureId);
  }

  return new Response(
    JSON.stringify({
      deleted: true,
      lectureId,
      r2Key: key,
      freedBytes: head.size,
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

/**
 * Lists all audio objects currently stored in R2 (paginated) for admin orphan detection.
 */
export async function listAllR2AudioKeys(
  bucket: R2BucketLike | undefined,
  prefix: string = 'audio/',
  maxObjects: number = 5000,
): Promise<Map<string, { size: number; uploadedAt: number }>> {
  const out = new Map<string, { size: number; uploadedAt: number }>();
  if (!bucket || typeof bucket.list !== 'function') {
    return out;
  }
  let cursor: string | undefined;
  while (out.size < maxObjects) {
    const page = await bucket.list({
      prefix,
      limit: Math.min(1000, maxObjects - out.size),
      cursor,
    });
    for (const obj of page.objects) {
      out.set(obj.key, {
        size: obj.size,
        uploadedAt: obj.uploaded ? obj.uploaded.getTime() : Date.now(),
      });
    }
    if (!page.truncated || !page.cursor) {
      break;
    }
    cursor = page.cursor;
  }
  return out;
}
