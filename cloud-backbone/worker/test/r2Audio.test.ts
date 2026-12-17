import { beforeEach, describe, expect, test } from 'bun:test';
import {
  buildTenantAudioKey,
  computeSha256Hex,
  handleR2AudioDownload,
  handleR2AudioUpload,
  parseSingleByteRange,
  validateLectureIdSegment,
  validateOggMagicBytes,
} from '../src/r2Audio';
import { CloudApiError } from '../src/types';
import { InMemoryR2Bucket } from './inMemoryR2';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

/**
 * Builds a minimal valid RFC 7845 / RFC 3533 Ogg/Opus byte stream with "OggS" + "OpusHead".
 */
export function buildValidOggOpusFixture(extraPayloadBytes: number = 128): Uint8Array<ArrayBuffer> {
  const opusHead = new Uint8Array([
    0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, // "OpusHead"
    0x01, // version
    0x01, // 1 channel (mono)
    0x38, 0x01, // pre-skip
    0x80, 0x3e, 0x00, 0x00, // 16000 Hz
    0x00, 0x00, // output gain
    0x00, // channel mapping family
  ]);
  const headerSize = 27 + 1; // 27 fixed + 1 segment table byte
  const total = headerSize + opusHead.byteLength + extraPayloadBytes;
  const out = new Uint8Array(new ArrayBuffer(total));
  // "OggS" capture pattern
  out[0] = 0x4f;
  out[1] = 0x67;
  out[2] = 0x67;
  out[3] = 0x53;
  // stream_structure_version = 0x00
  out[4] = 0x00;
  // header_type = BOS (0x02)
  out[5] = 0x02;
  // page_segments = 1
  out[26] = 0x01;
  out[27] = opusHead.byteLength;
  out.set(opusHead, 28);
  for (let i = 0; i < extraPayloadBytes; i += 1) {
    out[28 + opusHead.byteLength + i] = i & 0xff;
  }
  return out;
}

describe('R2 Audio Gateway — RFC 7845 OggS Hygiene, Tenant Isolation & HTTP 206 Range', () => {
  let bucket: InMemoryR2Bucket;

  beforeEach(() => {
    bucket = new InMemoryR2Bucket();
  });

  test('validates OggS magic bytes and rejects non-OggS files', () => {
    const ogg = buildValidOggOpusFixture(64);
    expect(validateOggMagicBytes(ogg)).toEqual({ valid: true, hasOpusHead: true });

    // WAV RIFF header rejected
    const wav = new Uint8Array(64);
    wav.set([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45], 0);
    expect(validateOggMagicBytes(wav).valid).toBe(false);

    // Invalid Ogg version byte (!= 0) rejected
    const badVersion = new Uint8Array(ogg);
    badVersion[4] = 0x01;
    expect(validateOggMagicBytes(badVersion).valid).toBe(false);

    // Truncated < 28 bytes rejected
    expect(validateOggMagicBytes(new Uint8Array([0x4f, 0x67, 0x67, 0x53])).valid).toBe(false);
  });

  test('rejects path traversal, slashes, null bytes, and URL-encoded traversal in lectureId', () => {
    const badIds = [
      '',
      '../other',
      '..',
      'a/b',
      'a\\b',
      'lec\0name',
      '%2e%2e',
      'lec%2fother',
      'lec%5cother',
      'lec%00',
      '-leading-dash',
      'a'.repeat(129),
    ];

    for (const id of badIds) {
      expect(() => validateLectureIdSegment(id)).toThrow(CloudApiError);
      expect(() => buildTenantAudioKey(USER_A, id)).toThrow(CloudApiError);
    }

    expect(buildTenantAudioKey(USER_A, 'lec_2026-01')).toBe(
      `audio/${USER_A}/lec_2026-01.ogg`,
    );
  });

  test('uploads valid OggS audio with SHA-256 verification and rejects bad content or oversized payloads', async () => {
    const ogg = buildValidOggOpusFixture(200);
    const expectedSha = await computeSha256Hex(ogg);

    const uploadRes = await handleR2AudioUpload(
      new Request('https://api.keyleaf.dev/v1/audio/lec-1', {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/ogg; codecs=opus' },
        body: ogg,
      }),
      bucket,
      USER_A,
      'lec-1',
    );

    expect(uploadRes.status).toBe(201);
    const meta = (await uploadRes.json()) as {
      lectureId: string;
      sizeBytes: number;
      sha256Hex: string;
      contentType: string;
      hasOpusHead: boolean;
    };
    expect(meta).toEqual({
      lectureId: 'lec-1',
      sizeBytes: ogg.byteLength,
      sha256Hex: expectedSha,
      contentType: 'audio/ogg',
      hasOpusHead: true,
    });
    expect(bucket.listKeys()).toEqual([`audio/${USER_A}/lec-1.ogg`]);

    // Reject HTML content type
    await expect(
      handleR2AudioUpload(
        new Request('https://api.keyleaf.dev/v1/audio/lec-2', {
          method: 'PUT',
          headers: { 'Content-Type': 'text/html' },
          body: ogg,
        }),
        bucket,
        USER_A,
        'lec-2',
      ),
    ).rejects.toThrow(CloudApiError);

    // Reject non-OggS payload even with audio/ogg Content-Type
    await expect(
      handleR2AudioUpload(
        new Request('https://api.keyleaf.dev/v1/audio/lec-2', {
          method: 'PUT',
          headers: { 'Content-Type': 'audio/ogg' },
          body: new TextEncoder().encode('NOT_AN_OGG_FILE_PADDING_PADDING_PADDING_PADDING'),
        }),
        bucket,
        USER_A,
        'lec-2',
      ),
    ).rejects.toThrow(CloudApiError);

    // Reject oversized stream exceeding maxBytes cap (no Content-Length header!)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(ogg);
        controller.close();
      },
    });
    await expect(
      handleR2AudioUpload(
        new Request('https://api.keyleaf.dev/v1/audio/lec-3', {
          method: 'PUT',
          headers: { 'Content-Type': 'audio/ogg' },
          body: stream,
        }),
        bucket,
        USER_A,
        'lec-3',
        { maxBytes: 64 },
      ),
    ).rejects.toThrow(CloudApiError);
  });

  test('enforces strict cross-tenant isolation in R2', async () => {
    const oggA = buildValidOggOpusFixture(100);
    await handleR2AudioUpload(
      new Request('https://api.keyleaf.dev/v1/audio/shared-id', {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/ogg' },
        body: oggA,
      }),
      bucket,
      USER_A,
      'shared-id',
    );

    // Tenant B cannot read Tenant A's audio under the same lectureId
    await expect(
      handleR2AudioDownload(
        new Request('https://api.keyleaf.dev/v1/audio/shared-id', { method: 'GET' }),
        bucket,
        USER_B,
        'shared-id',
      ),
    ).rejects.toThrow(CloudApiError);

    // Tenant B uploading the same lectureId stores under Tenant B's own prefix
    const oggB = buildValidOggOpusFixture(50);
    await handleR2AudioUpload(
      new Request('https://api.keyleaf.dev/v1/audio/shared-id', {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/ogg' },
        body: oggB,
      }),
      bucket,
      USER_B,
      'shared-id',
    );

    expect(bucket.listKeys()).toEqual([
      `audio/${USER_A}/shared-id.ogg`,
      `audio/${USER_B}/shared-id.ogg`,
    ]);
  });

  test('supports full GET (200) and RFC 9110 Range seeks (206 Partial Content & 416)', async () => {
    const ogg = buildValidOggOpusFixture(200);
    await handleR2AudioUpload(
      new Request('https://api.keyleaf.dev/v1/audio/lec-seek', {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/ogg' },
        body: ogg,
      }),
      bucket,
      USER_A,
      'lec-seek',
    );

    // Full download -> 200 + Accept-Ranges: bytes
    const fullRes = await handleR2AudioDownload(
      new Request('https://api.keyleaf.dev/v1/audio/lec-seek', { method: 'GET' }),
      bucket,
      USER_A,
      'lec-seek',
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('accept-ranges')).toBe('bytes');
    expect(fullRes.headers.get('content-length')).toBe(String(ogg.byteLength));
    const fullBytes = new Uint8Array(await fullRes.arrayBuffer());
    expect(fullBytes).toEqual(ogg);

    // Bounded range bytes=10-41 -> 206 Partial Content
    const sliceRes = await handleR2AudioDownload(
      new Request('https://api.keyleaf.dev/v1/audio/lec-seek', {
        method: 'GET',
        headers: { Range: 'bytes=10-41' },
      }),
      bucket,
      USER_A,
      'lec-seek',
    );
    expect(sliceRes.status).toBe(206);
    expect(sliceRes.headers.get('accept-ranges')).toBe('bytes');
    expect(sliceRes.headers.get('content-range')).toBe(`bytes 10-41/${ogg.byteLength}`);
    expect(sliceRes.headers.get('content-length')).toBe('32');
    expect(new Uint8Array(await sliceRes.arrayBuffer())).toEqual(ogg.subarray(10, 42));

    // Open-ended range bytes=200- -> 206
    const openRes = await handleR2AudioDownload(
      new Request('https://api.keyleaf.dev/v1/audio/lec-seek', {
        method: 'GET',
        headers: { Range: 'bytes=200-' },
      }),
      bucket,
      USER_A,
      'lec-seek',
    );
    expect(openRes.status).toBe(206);
    expect(openRes.headers.get('content-range')).toBe(
      `bytes 200-${ogg.byteLength - 1}/${ogg.byteLength}`,
    );
    expect(new Uint8Array(await openRes.arrayBuffer())).toEqual(ogg.subarray(200));

    // Suffix range bytes=-16 -> 206
    const suffixRes = await handleR2AudioDownload(
      new Request('https://api.keyleaf.dev/v1/audio/lec-seek', {
        method: 'GET',
        headers: { Range: 'bytes=-16' },
      }),
      bucket,
      USER_A,
      'lec-seek',
    );
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get('content-range')).toBe(
      `bytes ${ogg.byteLength - 16}-${ogg.byteLength - 1}/${ogg.byteLength}`,
    );
    expect(new Uint8Array(await suffixRes.arrayBuffer())).toEqual(
      ogg.subarray(ogg.byteLength - 16),
    );

    // Out-of-bounds / invalid / multi-range -> 416 Range Not Satisfiable
    for (const badRange of [
      `bytes=${ogg.byteLength}-`,
      'bytes=50-10',
      'bytes=-0',
      'bytes=0-10, 20-30',
      'items=0-5',
    ]) {
      expect(parseSingleByteRange(badRange, ogg.byteLength)).toBeNull();
      const res416 = await handleR2AudioDownload(
        new Request('https://api.keyleaf.dev/v1/audio/lec-seek', {
          method: 'GET',
          headers: { Range: badRange },
        }),
        bucket,
        USER_A,
        'lec-seek',
      );
      expect(res416.status).toBe(416);
      expect(res416.headers.get('content-range')).toBe(`bytes */${ogg.byteLength}`);
    }
  });
});
