import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import uxRules from '../../../../contracts/lexicon/ux-rules.json';
import {
  CLOUD_SYNC_USER_MESSAGES,
  CloudSyncClient,
  CloudSyncError,
  isValidOggSBlob,
  validateCloudBaseUrl,
} from './cloudSyncClient';
import { OggOpusMuxer } from './oggOpusMuxer';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function assertCleanUserMessage(message: string): void {
  expect(message.trim().length).toBeGreaterThan(0);
  const emojiRe = new RegExp(uxRules.bannedEmoji.source, uxRules.bannedEmoji.flags);
  expect(emojiRe.test(message), `Message must not contain emojis: ${message}`).toBe(false);
  for (const rule of uxRules.bannedJargon) {
    const jargonRe = new RegExp(rule.source, rule.flags);
    expect(jargonRe.test(message), `Message matched banned jargon "${rule.term}": ${message}`).toBe(
      false,
    );
  }
}

function makeValidOggBytes(): Uint8Array {
  const muxer = new OggOpusMuxer({ serialNumber: 0x4b45594c, flushIntervalMs: 1_000 });
  const parts: Uint8Array[] = [];
  for (let i = 0; i < 10; i += 1) {
    const out = muxer.pushPacket(new Uint8Array(32).fill(0xfc));
    if (out) parts.push(out);
  }
  parts.push(muxer.finalize());
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    combined.set(p, offset);
    offset += p.byteLength;
  }
  return combined;
}

describe('CloudSyncClient (cloud-backbone/worker/ HTTP client)', () => {
  it('enforces HTTPS-only base URL with strict 127.0.0.1/localhost dev exception and zero localStorage usage', () => {
    expect(validateCloudBaseUrl('https://cloud.keyleaf.app/')).toBe('https://cloud.keyleaf.app');
    expect(validateCloudBaseUrl('https://cloud.keyleaf.app/api/')).toBe('https://cloud.keyleaf.app/api');
    expect(validateCloudBaseUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(validateCloudBaseUrl('http://localhost:8787/')).toBe('http://localhost:8787');

    const rejected = [
      '',
      'http://cloud.keyleaf.app',
      'http://192.168.1.50:8787',
      'http://127.0.0.1.evil.example',
      'http://localhost.evil.example',
      'http://[::1]:8787',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:secret@cloud.keyleaf.app',
      'https://cloud.keyleaf.app?token=1',
      'https://cloud.keyleaf.app#frag',
      'https://169.254.169.254/latest/meta-data',
      'https://metadata.google.internal',
      'https://[fd00:ec2::254]',
      'https://[::ffff:169.254.169.254]',
    ];
    for (const url of rejected) {
      expect(() => validateCloudBaseUrl(url), `Expected rejected base URL: ${url}`).toThrow(
        CloudSyncError,
      );
    }

    // Source audit: CloudSyncClient NEVER reads or writes localStorage or sessionStorage!
    const source = fs.readFileSync(path.join(HERE, 'cloudSyncClient.ts'), 'utf8');
    expect(source).not.toMatch(/\blocalStorage\b/);
    expect(source).not.toMatch(/\bsessionStorage\b/);
  });

  it('guarantees every user-facing error message in CLOUD_SYNC_USER_MESSAGES is jargon-free and emoji-free', () => {
    for (const msg of Object.values(CLOUD_SYNC_USER_MESSAGES)) {
      assertCleanUserMessage(msg);
    }
  });

  it('sends in-memory bearer token only, supports HttpOnly cookie mode, and fails closed when unauthenticated', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ops: [], latestSeq: 0, hasMore: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    // 1. No token and no cookie auth -> fails closed BEFORE fetch
    const unauthClient = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => null,
      fetchFn: fetchMock,
    });
    await expect(unauthClient.pullOps(0, 50)).rejects.toMatchObject({
      status: 401,
      hostErrorCode: 'PERMISSION_DENIED',
      reason: 'AUTH_REQUIRED',
    });

    // 1b. Non-ASCII, whitespace, or CRLF bearer tokens fail closed BEFORE fetch
    for (const badToken of ['tok bad', 'tok\tbad', 'tok\r\nInject: 1', 'tok\u201Cbad', 'tok\u00A0bad']) {
      const badTokenClient = new CloudSyncClient({
        baseUrl: 'https://cloud.keyleaf.app',
        getAuthToken: () => badToken,
        fetchFn: fetchMock,
      });
      await expect(badTokenClient.pullOps(0, 50)).rejects.toMatchObject({
        status: 401,
        hostErrorCode: 'PERMISSION_DENIED',
        reason: 'AUTH_REQUIRED',
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. In-memory token provider -> Bearer header, credentials: omit, cache: no-store, redirect: error
    let currentToken = 'eyJhbGciOiJFUzI1NiJ9.payload.sig';
    const bearerClient = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => currentToken,
      fetchFn: fetchMock,
    });
    await bearerClient.pullOps(10, 999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [reqUrl, reqInit] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(reqUrl).toBe('https://cloud.keyleaf.app/v1/sync/ops?afterSeq=10&limit=500');
    expect((reqInit.headers as Headers).get('Authorization')).toBe(`Bearer ${currentToken}`);
    expect(reqInit.credentials).toBe('omit');
    expect(reqInit.cache).toBe('no-store');
    expect(reqInit.redirect).toBe('error');

    // 3. HttpOnly cookie auth mode -> credentials: include and no Authorization header
    const cookieClient = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      useCookieAuth: true,
      fetchFn: fetchMock,
    });
    await cookieClient.pullOps(0, 20);
    const [, cookieInit] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[1] as [
      string,
      RequestInit,
    ];
    expect((cookieInit.headers as Headers).get('Authorization')).toBeNull();
    expect(cookieInit.credentials).toBe('include');
  });

  it('calls /v1/sync/ops (POST/GET) and /v1/sync/rebalance and surfaces user_locked conflicts cleanly', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/sync/ops') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: 'op_1',
                outcome: 'APPLIED',
                serverSeq: 41,
                revision: 2,
                conflictReason: null,
                needsRebalance: true,
              },
              {
                clientOpId: 'op_2',
                outcome: 'CONFLICT',
                serverSeq: null,
                revision: 3,
                conflictReason: 'USER_LOCKED',
                needsRebalance: false,
              },
            ],
            shouldRebalanceLectureIds: ['lec_1'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/sync/rebalance') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            lectureId: 'lec_1',
            rebalanceEpoch: 1,
            serverSeq: 42,
            updatedCount: 2,
            keyMap: { blk_1: 'V', blk_2: 'l' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const client = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => 'jwt-mem-token',
      fetchFn: fetchMock,
    });

    const pushRes = await client.pushOps([
      {
        clientOpId: 'op_1',
        lectureId: 'lec_1',
        entityId: 'blk_1',
        opKind: 'user_edit_block',
        actor: 'user',
        baseRevision: 1,
        payload: { contentMd: 'Updated note' },
      },
      {
        clientOpId: 'op_2',
        lectureId: 'lec_1',
        entityId: 'blk_2',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 2,
        payload: { contentMd: 'AI attempted overwrite' },
      },
    ]);
    expect(pushRes.shouldRebalanceLectureIds).toEqual(['lec_1']);
    expect(pushRes.lockedConflicts).toHaveLength(1);
    expect(pushRes.lockedConflicts[0]!.clientOpId).toBe('op_2');

    const rebalanced = await client.rebalanceLecture('lec_1');
    expect(rebalanced.rebalanceEpoch).toBe(1);
    expect(rebalanced.keyMap).toEqual({ blk_1: 'V', blk_2: 'l' });
  });

  it('rejects non-OggS upload blobs and traversal IDs before network, and supports PUT + Range GET on /v1/audio/:lectureId', async () => {
    const oggBytes = makeValidOggBytes();
    expect(isValidOggSBlob(oggBytes)).toBe(true);
    expect(isValidOggSBlob(new TextEncoder().encode('RIFFxxxxWAVEfmt '))).toBe(false);
    expect(isValidOggSBlob(new Uint8Array(10))).toBe(false);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://cloud.keyleaf.app/v1/audio/lec_audio_1' && init?.method === 'PUT') {
        expect((init.headers as Headers).get('Content-Type')).toBe('audio/ogg');
        return new Response(
          JSON.stringify({
            lectureId: 'lec_audio_1',
            sizeBytes: oggBytes.byteLength,
            sha256Hex: 'a'.repeat(64),
            contentType: 'audio/ogg',
            hasOpusHead: true,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://cloud.keyleaf.app/v1/audio/lec_audio_1' && init?.method === 'GET') {
        const range = (init.headers as Headers).get('Range');
        expect(range).toBe('bytes=0-31');
        return new Response(oggBytes.slice(0, 32), {
          status: 206,
          headers: {
            'Content-Type': 'audio/ogg',
            'Content-Range': `bytes 0-31/${oggBytes.byteLength}`,
            ETag: '"etag-123"',
          },
        });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const client = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => 'jwt-mem-token',
      fetchFn: fetchMock,
    });

    // Rejects WAV / non-OggS and path traversal BEFORE calling fetch
    const fakeWav = new TextEncoder().encode('RIFF0000WAVEfmt 12345678901234567890');
    await expect(client.uploadAudio('lec_audio_1', fakeWav)).rejects.toMatchObject({
      status: 400,
      reason: 'INVALID_AUDIO',
    });
    await expect(client.uploadAudio('../escape', oggBytes)).rejects.toMatchObject({
      status: 400,
      reason: 'INVALID_INPUT',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const uploaded = await client.uploadAudio('lec_audio_1', oggBytes);
    expect(uploaded.hasOpusHead).toBe(true);
    expect(uploaded.sizeBytes).toBe(oggBytes.byteLength);

    const partial = await client.downloadAudio('lec_audio_1', { start: 0, end: 31 });
    expect(partial.status).toBe(206);
    expect(partial.bytes).toEqual(oggBytes.slice(0, 32));
    expect(partial.totalBytes).toBe(oggBytes.byteLength);
    expect(partial.etag).toBe('"etag-123"');
  });

  it('calls /v1/synthesis/:action for ask, polish, rebuild, and chunk_synthesis with validated OggS audio', async () => {
    const oggBytes = makeValidOggBytes();
    const seenPaths: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      seenPaths.push(url.pathname);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenBodies.push(body);
      const action = url.pathname.split('/').pop()!;
      return new Response(
        JSON.stringify({
          action,
          lectureId: body['lectureId'],
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          audioDeliveryMode: body['audioOggBase64'] ? 'ogg_passthrough' : 'text_only',
          verbatimTranscript: 'Sample transcript',
          answerMd: action === 'ask' ? 'Answer here.' : null,
          citations: [],
          mutations: [],
          skippedLockedBlockIds: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new CloudSyncClient({
      baseUrl: 'http://127.0.0.1:8787',
      getAuthToken: () => 'dev-token',
      fetchFn: fetchMock,
    });

    const askRes = await client.runSynthesis('ask', {
      lectureId: 'lec_1',
      question: 'What is AVL balance factor?',
      existingBlocks: [],
    });
    expect(askRes.answerMd).toBe('Answer here.');

    const chunkRes = await client.runSynthesis('chunk_synthesis', {
      lectureId: 'lec_1',
      audioOggBytes: oggBytes,
      existingBlocks: [],
    });
    expect(chunkRes.audioDeliveryMode).toBe('ogg_passthrough');

    await client.runSynthesis('polish', { lectureId: 'lec_1', existingBlocks: [] });
    await client.runSynthesis('rebuild', { lectureId: 'lec_1', existingBlocks: [] });

    expect(seenPaths).toEqual([
      '/v1/synthesis/ask',
      '/v1/synthesis/chunk_synthesis',
      '/v1/synthesis/polish',
      '/v1/synthesis/rebuild',
    ]);
    expect(typeof seenBodies[1]!['audioOggBase64']).toBe('string');
    for (const body of seenBodies) {
      expect(body['upstreamUrl']).toBeUndefined();
    }
  });

  it('maps 409 CONFLICT (user_locked) and raw server exceptions to sanitized jargon-free CloudSyncError / HostError', async () => {
    const secretStack = 'Postgres SQLite Exception stacktrace Bearer sk-leak-999 at worker.ts:409';
    const responses = [
      new Response(JSON.stringify({ error: { code: 'USER_LOCKED', userMessage: secretStack } }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
      new Response(JSON.stringify({ error: { code: 'REVISION_MISMATCH', userMessage: secretStack } }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
      new Response(secretStack, { status: 500 }),
      new Response(secretStack, { status: 503 }),
    ];
    let idx = 0;
    const fetchMock = vi.fn(async () => responses[idx++]!) as unknown as typeof fetch;

    const client = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => 'jwt-token',
      fetchFn: fetchMock,
    });

    // 1. 409 USER_LOCKED
    try {
      await client.rebalanceLecture('lec_1');
      expect.unreachable('Expected 409 USER_LOCKED error');
    } catch (err) {
      expect(err).toBeInstanceOf(CloudSyncError);
      const syncErr = err as CloudSyncError;
      expect(syncErr.status).toBe(409);
      expect(syncErr.isUserLocked).toBe(true);
      expect(syncErr.toHostError()).toEqual({
        code: 'CONFLICT',
        userMessage: CLOUD_SYNC_USER_MESSAGES.CONFLICT_USER_LOCKED,
      });
      expect(syncErr.userMessage).not.toContain('sk-leak');
      assertCleanUserMessage(syncErr.userMessage);
    }

    // 2. 409 stale revision conflict
    try {
      await client.rebalanceLecture('lec_1');
      expect.unreachable('Expected 409 CONFLICT error');
    } catch (err) {
      const syncErr = err as CloudSyncError;
      expect(syncErr.status).toBe(409);
      expect(syncErr.isUserLocked).toBe(false);
      expect(syncErr.hostErrorCode).toBe('CONFLICT');
      assertCleanUserMessage(syncErr.userMessage);
    }

    // 3. 500 raw stacktrace sanitized
    try {
      await client.rebalanceLecture('lec_1');
      expect.unreachable('Expected 500 error');
    } catch (err) {
      const syncErr = err as CloudSyncError;
      expect(syncErr.hostErrorCode).toBe('INTERNAL_ERROR');
      expect(syncErr.userMessage).not.toContain('sk-leak');
      assertCleanUserMessage(syncErr.userMessage);
    }

    // 4. 503 service unavailable sanitized
    try {
      await client.rebalanceLecture('lec_1');
      expect.unreachable('Expected 503 error');
    } catch (err) {
      const syncErr = err as CloudSyncError;
      expect(syncErr.hostErrorCode).toBe('NETWORK_ERROR');
      assertCleanUserMessage(syncErr.userMessage);
    }
  });
});
