import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import uxRules from '../../../../contracts/lexicon/ux-rules.json';
import {
  CLOUD_SYNC_USER_MESSAGES,
  CloudSyncClient,
  CloudSyncError,
  DEFAULT_MAX_SYNTHESIS_AUDIO_BYTES,
  isValidOggSBlob,
  isValidWavBlob,
  validateCloudBaseUrl,
  type CloudSyncOpInput,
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
      'https://[::ffff:100.100.100.200]',
      'https://[::ffff:192.0.0.192]',
      'https://[fe90::1]',
      'https://[febf::1]',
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
    // 1c. Throwing getAuthToken callback is caught and mapped to sanitized AUTH_REQUIRED without leaking internals
    const throwingTokenClient = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: async () => {
        throw new Error('Keychain stacktrace Bearer sk-secret-crash');
      },
      fetchFn: fetchMock,
    });
    try {
      await throwingTokenClient.pullOps(0, 50);
      expect.unreachable('Expected AUTH_REQUIRED on throwing token provider');
    } catch (err) {
      expect(err).toBeInstanceOf(CloudSyncError);
      const syncErr = err as CloudSyncError;
      expect(syncErr.status).toBe(401);
      expect(syncErr.hostErrorCode).toBe('PERMISSION_DENIED');
      expect(syncErr.reason).toBe('AUTH_REQUIRED');
      expect(syncErr.userMessage).not.toContain('sk-secret-crash');
      assertCleanUserMessage(syncErr.userMessage);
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

  it('rejects ranged 200 OK, mismatched Content-Range offsets, oversized Content-Length (cancelling streams), oversized synthesis audio, and invalid pushOps envelopes before network', async () => {
    const oggBytes = makeValidOggBytes();

    // 1. Range request receiving 200 OK -> rejected and stream body cancelled
    const cancel200 = vi.fn(async () => undefined);
    const body200 = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(oggBytes);
      },
      cancel: cancel200,
    });
    const fetch200 = vi.fn(async () => new Response(body200, { status: 200 })) as unknown as typeof fetch;
    const client200 = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => 'jwt-token',
      fetchFn: fetch200,
    });
    await expect(client200.downloadAudio('lec_1', { start: 10, end: 31 })).rejects.toMatchObject({
      reason: 'AUDIO_RANGE_INVALID',
    });
    expect(cancel200).toHaveBeenCalledTimes(1);

    // 2. Range request receiving 206 with mismatched Content-Range start or end > requested -> rejected and cancelled
    for (const badRangeHeader of [null, 'bytes 0-31/1000', 'bytes 10-40/1000', 'bytes invalid']) {
      const cancel206 = vi.fn(async () => undefined);
      const body206 = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(22));
        },
        cancel: cancel206,
      });
      const headers = new Headers();
      if (badRangeHeader !== null) headers.set('Content-Range', badRangeHeader);
      const fetch206 = vi.fn(
        async () => new Response(body206, { status: 206, headers }),
      ) as unknown as typeof fetch;
      const client206 = new CloudSyncClient({
        baseUrl: 'https://cloud.keyleaf.app',
        getAuthToken: () => 'jwt-token',
        fetchFn: fetch206,
      });
      await expect(
        client206.downloadAudio('lec_1', { start: 10, end: 31 }),
        `Expected rejected Content-Range: ${String(badRangeHeader)}`,
      ).rejects.toMatchObject({
        reason: 'AUDIO_RANGE_INVALID',
      });
      expect(cancel206).toHaveBeenCalledTimes(1);
    }

    // 3. Declared Content-Length > maxAudioBytes -> rejected and response.body cancelled immediately
    const cancelHuge = vi.fn(async () => undefined);
    const bodyHuge = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(16));
      },
      cancel: cancelHuge,
    });
    const fetchHuge = vi.fn(
      async () =>
        new Response(bodyHuge, {
          status: 200,
          headers: { 'Content-Length': String(100 * 1024 * 1024) },
        }),
    ) as unknown as typeof fetch;
    const clientHuge = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => 'jwt-token',
      fetchFn: fetchHuge,
      maxAudioBytes: 1024,
    });
    await expect(clientHuge.downloadAudio('lec_1')).rejects.toMatchObject({
      status: 413,
      reason: 'AUDIO_TOO_LARGE',
    });
    expect(cancelHuge).toHaveBeenCalledTimes(1);

    // 4. Synthesis audio > maxSynthesisAudioBytes (default 5 MiB) rejected BEFORE fetch/base64
    const neverFetch = vi.fn() as unknown as typeof fetch;
    const strictClient = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => 'jwt-token',
      fetchFn: neverFetch,
      maxSynthesisAudioBytes: 64,
    });
    expect(DEFAULT_MAX_SYNTHESIS_AUDIO_BYTES).toBe(5 * 1024 * 1024);
    expect(oggBytes.byteLength).toBeGreaterThan(64);
    await expect(
      strictClient.runSynthesis('chunk_synthesis', {
        lectureId: 'lec_1',
        audioOggBytes: oggBytes,
        existingBlocks: [],
      }),
    ).rejects.toMatchObject({
      status: 413,
      reason: 'AUDIO_TOO_LARGE',
    });

    // 5. Malformed pushOps envelopes rejected fail-closed BEFORE fetch
    const badOps: CloudSyncOpInput[] = [
      {
        clientOpId: 'rebalance:lec_1:1',
        lectureId: 'lec_1',
        entityId: 'blk_1',
        opKind: 'update_block',
        actor: 'user',
        payload: {},
      },
      {
        clientOpId: 'op_1',
        lectureId: '../escape',
        entityId: 'blk_1',
        opKind: 'update_block',
        actor: 'user',
        payload: {},
      },
      {
        clientOpId: 'op_2',
        lectureId: 'lec_1',
        entityId: 'blk_1',
        opKind: 'rebalance_lecture_keys' as CloudSyncOpInput['opKind'],
        actor: 'user',
        payload: {},
      },
      {
        clientOpId: 'op_3',
        lectureId: 'lec_1',
        entityId: 'blk_1',
        opKind: 'update_block',
        actor: 'system_rebalance' as CloudSyncOpInput['actor'],
        payload: {},
      },
      {
        clientOpId: 'op_4',
        lectureId: 'lec_1',
        entityId: 'blk_1',
        opKind: 'update_block',
        actor: 'user',
        baseRevision: -1,
        payload: {},
      },
    ];
    for (const badOp of badOps) {
      await expect(strictClient.pushOps([badOp])).rejects.toMatchObject({
        status: 400,
        reason: 'INVALID_INPUT',
      });
    }
    expect(neverFetch).not.toHaveBeenCalled();
  });

  it('fetches /v1/health unauthenticated and /v1/models with optional auth, sanitizing invalid models and supporting default*ModelId aliases', async () => {
    const calls: Array<{ url: string; auth: string | null; credentials: RequestCredentials | undefined; cache: RequestCache | undefined; redirect: RequestRedirect | undefined }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        auth: (init?.headers as Headers | undefined)?.get('Authorization') ?? null,
        credentials: init?.credentials,
        cache: init?.cache,
        redirect: init?.redirect,
      });
      if (url.endsWith('/v1/health')) {
        return new Response(
          JSON.stringify({ ok: true, service: 'keyleaf-cloud-backbone', version: '1.5.0' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            catalogVersion: 3,
            updatedAt: 1765450000000,
            defaultFastModelId: 'gemini-flash-lite-latest',
            defaultDeepModelId: 'gemini-2.5-pro',
            serverModeAvailable: true,
            byokAllowed: true,
            models: [
              {
                id: 'gemini-2.5-pro',
                displayName: 'Gemini 2.5 Pro',
                provider: 'gemini',
                tier: 'deep',
                roles: ['deep'],
                supportsAudio: false,
                supportsNativeOgg: false,
                supportsStreaming: true,
                priority: 20,
                isDefaultFast: true,
                isDefaultDeep: false,
              },
              {
                id: 'gemini-flash-lite-latest',
                displayName: 'Gemini Flash Lite',
                provider: 'gemini',
                tier: 'fast',
                roles: ['fast', 'deep'],
                supportsAudio: true,
                supportsNativeOgg: true,
                supportsStreaming: true,
                priority: 10,
                isDefaultFast: false,
                isDefaultDeep: true,
              },
              {
                id: '../bad-model',
                displayName: 'Invalid',
                provider: 'gemini',
                tier: 'fast',
                priority: 1,
              },
              {
                id: 'disabled-model',
                displayName: 'Disabled Model',
                provider: 'gemini',
                tier: 'fast',
                enabled: false,
                priority: 2,
              },
              {
                id: 'blank-name',
                displayName: '   ',
                provider: 'gemini',
                tier: 'fast',
                priority: 3,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    // 1. Unauthenticated health + unauthenticated model catalog
    const anonClient = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      fetchFn: fetchMock,
    });
    const health = await anonClient.checkHealth();
    expect(health.ok).toBe(true);
    expect(health.service).toBe('keyleaf-cloud-backbone');
    expect(health.version).toBe('1.5.0');
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);

    const catalog = await anonClient.listServerModels();
    expect(catalog.catalogVersion).toBe(3);
    expect(catalog.defaultFastModel).toBe('gemini-flash-lite-latest');
    expect(catalog.defaultDeepModel).toBe('gemini-2.5-pro');
    expect(catalog.serverModeAvailable).toBe(true);
    expect(catalog.byokAllowed).toBe(true);
    expect(catalog.models.map((m) => m.id)).toEqual(['gemini-flash-lite-latest', 'gemini-2.5-pro']);
    expect(catalog.models[0]!.isDefaultFast).toBe(true);
    expect(catalog.models[0]!.isDefaultDeep).toBe(false);
    expect(catalog.models[1]!.isDefaultFast).toBe(false);
    expect(catalog.models[1]!.isDefaultDeep).toBe(true);

    // 2. Authenticated model catalog sends Bearer header; cookie mode sends credentials: include
    const authClient = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => 'jwt-catalog-token',
      fetchFn: fetchMock,
    });
    await authClient.listServerModels();

    const cookieClient = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      useCookieAuth: true,
      fetchFn: fetchMock,
    });
    await cookieClient.listServerModels();

    expect(calls[0]).toMatchObject({
      url: 'https://cloud.keyleaf.app/v1/health',
      auth: null,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
    expect(calls[1]).toMatchObject({
      url: 'https://cloud.keyleaf.app/v1/models',
      auth: null,
      credentials: 'omit',
    });
    expect(calls[2]).toMatchObject({
      url: 'https://cloud.keyleaf.app/v1/models',
      auth: 'Bearer jwt-catalog-token',
      credentials: 'omit',
    });
    expect(calls[3]).toMatchObject({
      url: 'https://cloud.keyleaf.app/v1/models',
      auth: null,
      credentials: 'include',
    });

    // 3. Rejects oversized /v1/models catalog (> 256 KiB)
    const hugeFetch = vi.fn(async () =>
      new Response(JSON.stringify({ models: [{ id: 'm', displayName: 'x'.repeat(300 * 1024) }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
    const hugeClient = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      fetchFn: hugeFetch,
    });
    await expect(hugeClient.listServerModels()).rejects.toMatchObject({
      status: 413,
      reason: 'INTERNAL_ERROR',
    });
  });

  it('validates optional audioWavBytes on runSynthesis and maps MODEL_NOT_AVAILABLE, MODEL_DISABLED, RATE_LIMITED, QUOTA_EXCEEDED, and USER_SUSPENDED cleanly', async () => {
    const validWav = new Uint8Array(64);
    validWav.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    validWav.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    expect(isValidWavBlob(validWav)).toBe(true);
    expect(isValidWavBlob(new Uint8Array(20))).toBe(false);
    expect(isValidWavBlob(makeValidOggBytes())).toBe(false);

    const seenBodies: Array<Record<string, unknown>> = [];
    const responses: Response[] = [
      new Response(
        JSON.stringify({
          action: 'chunk_synthesis',
          lectureId: 'lec_wav',
          provider: 'gemini',
          model: 'gemini-flash-lite-latest',
          audioDeliveryMode: 'wav_passthrough',
          verbatimTranscript: 'WAV chunk heard',
          answerMd: null,
          citations: [],
          mutations: [],
          skippedLockedBlockIds: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
      new Response(JSON.stringify({ error: { code: 'MODEL_NOT_AVAILABLE' } }), { status: 404 }),
      new Response(JSON.stringify({ error: { code: 'MODEL_DISABLED' } }), { status: 400 }),
      new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), { status: 429 }),
      new Response(JSON.stringify({ error: { code: 'QUOTA_EXCEEDED' } }), { status: 429 }),
      new Response(JSON.stringify({ error: { code: 'USER_SUSPENDED' } }), { status: 403 }),
    ];
    let idx = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return responses[idx++]!;
    }) as unknown as typeof fetch;

    const client = new CloudSyncClient({
      baseUrl: 'https://cloud.keyleaf.app',
      getAuthToken: () => 'jwt-token',
      fetchFn: fetchMock,
    });

    // Rejects invalid WAV or dual OGG+WAV before network
    await expect(
      client.runSynthesis('chunk_synthesis', {
        lectureId: 'lec_wav',
        audioWavBytes: new Uint8Array(64),
        existingBlocks: [],
      }),
    ).rejects.toMatchObject({ status: 400, reason: 'INVALID_AUDIO' });
    await expect(
      client.runSynthesis('chunk_synthesis', {
        lectureId: 'lec_wav',
        audioOggBytes: makeValidOggBytes(),
        audioWavBytes: validWav,
        existingBlocks: [],
      }),
    ).rejects.toMatchObject({ status: 400, reason: 'INVALID_INPUT' });
    expect(fetchMock).not.toHaveBeenCalled();

    // Valid WAV succeeds and sends audioWavBase64
    const wavRes = await client.runSynthesis('chunk_synthesis', {
      lectureId: 'lec_wav',
      model: 'gemini-flash-lite-latest',
      audioWavBytes: validWav,
      existingBlocks: [],
    });
    expect(wavRes.audioDeliveryMode).toBe('wav_passthrough');
    expect(typeof seenBodies[0]!['audioWavBase64']).toBe('string');
    expect(seenBodies[0]!['audioOggBase64']).toBeUndefined();

    // Domain error mappings
    const expectedErrors: Array<{
      reason: string;
      hostErrorCode: string;
      message: string;
    }> = [
      {
        reason: 'MODEL_NOT_ALLOWED',
        hostErrorCode: 'NOT_FOUND',
        message: CLOUD_SYNC_USER_MESSAGES.MODEL_NOT_ALLOWED,
      },
      {
        reason: 'MODEL_NOT_ALLOWED',
        hostErrorCode: 'NOT_FOUND',
        message: CLOUD_SYNC_USER_MESSAGES.MODEL_NOT_ALLOWED,
      },
      {
        reason: 'RATE_LIMITED',
        hostErrorCode: 'NETWORK_ERROR',
        message: CLOUD_SYNC_USER_MESSAGES.RATE_LIMITED,
      },
      {
        reason: 'QUOTA_EXCEEDED',
        hostErrorCode: 'NETWORK_ERROR',
        message: CLOUD_SYNC_USER_MESSAGES.QUOTA_EXCEEDED,
      },
      {
        reason: 'USER_SUSPENDED',
        hostErrorCode: 'PERMISSION_DENIED',
        message: CLOUD_SYNC_USER_MESSAGES.USER_SUSPENDED,
      },
    ];

    for (const expected of expectedErrors) {
      try {
        await client.runSynthesis('polish', { lectureId: 'lec_wav', existingBlocks: [] });
        expect.unreachable(`Expected error ${expected.reason}`);
      } catch (err) {
        expect(err).toBeInstanceOf(CloudSyncError);
        const syncErr = err as CloudSyncError;
        expect(syncErr.reason).toBe(expected.reason);
        expect(syncErr.hostErrorCode).toBe(expected.hostErrorCode);
        expect(syncErr.userMessage).toBe(expected.message);
        assertCleanUserMessage(syncErr.userMessage);
      }
    }
  });

  it('invokes globalThis.fetch with globalThis receiver (Chromium Illegal invocation regression)', async () => {
    const originalFetch = globalThis.fetch;
    const strictFetch = function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      expect(String(input)).toBe('https://api.keyleaf.dev/v1/health');
      expect(init?.method).toBe('GET');
      return Promise.resolve(
        new Response(
          JSON.stringify({ ok: true, service: 'keyleaf-cloud-backbone', version: '1.0.0' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    };

    globalThis.fetch = strictFetch as typeof fetch;
    try {
      const client = new CloudSyncClient({ baseUrl: 'https://api.keyleaf.dev' });
      const health = await client.checkHealth();
      expect(health.ok).toBe(true);
      expect(health.service).toBe('keyleaf-cloud-backbone');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('pushes entity-level ops (course, lecture, preferences), deletes audio, and parses serverModeReason', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });

      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const parsed = JSON.parse(String(init?.body)) as { ops: Array<{ clientOpId: string }> };
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op, i) => ({
              clientOpId: op.clientOpId,
              outcome: 'APPLIED',
              serverSeq: i + 1,
              revision: null,
              conflictReason: null,
              needsRebalance: false,
            })),
            shouldRebalanceLectureIds: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/audio/lec_del_1') && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/v1/models') && method === 'GET') {
        return new Response(
          JSON.stringify({
            catalogVersion: 1,
            updatedAt: 1000,
            defaultFastModel: 'gemini-2.5-flash-lite',
            defaultDeepModel: 'gemini-2.5-flash',
            serverModeAvailable: false,
            serverModeReason: 'no_provider_keys',
            byokAllowed: true,
            models: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 404 });
    });

    const client = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'tok_123',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const pushRes = await client.pushOps([
      {
        clientOpId: 'op_course_1',
        entityId: 'course_1',
        opKind: 'upsert_course',
        actor: 'user',
        payload: { title: 'Linear Algebra', colorHex: '#2563EB', glossaryHint: 'matrix' },
      },
      {
        clientOpId: 'op_lec_1',
        lectureId: 'lec_1',
        entityId: 'lec_1',
        opKind: 'upsert_lecture',
        actor: 'user',
        payload: { courseId: 'course_1', title: 'Eigenvalues', status: 'COMPLETED' },
      },
      {
        clientOpId: 'op_prefs_1',
        entityId: 'studio_preferences',
        opKind: 'update_preferences',
        actor: 'user',
        payload: { summaryStyle: 'study' },
      },
      {
        clientOpId: 'op_lec_del',
        lectureId: 'lec_1',
        entityId: 'lec_1',
        opKind: 'delete_lecture',
        actor: 'user',
        payload: {},
      },
      {
        clientOpId: 'op_course_del',
        entityId: 'course_1',
        opKind: 'delete_course',
        actor: 'user',
        payload: {},
      },
    ]);

    expect(pushRes.results).toHaveLength(5);
    expect(pushRes.results.every((r) => r.outcome === 'APPLIED')).toBe(true);

    const deleted = await client.deleteAudio('lec_del_1');
    expect(deleted).toEqual({ deleted: true, lectureId: 'lec_del_1' });

    const catalog = await client.listServerModels();
    expect(catalog.serverModeAvailable).toBe(false);
    expect(catalog.serverModeReason).toBe('no_provider_keys');
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/v1/audio/lec_del_1'))).toBe(true);
  });
});
