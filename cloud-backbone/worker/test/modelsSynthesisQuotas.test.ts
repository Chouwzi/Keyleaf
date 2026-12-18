import { describe, expect, test } from 'bun:test';
import { generateEs256KeyPair, signEs256Jwt } from '../src/auth';
import { clearModelsCatalogCache } from '../src/d1Storage';
import { createCloudBackboneWorker } from '../src/index';
import { NoteSynthesisModule } from '../src/noteSynthesis';
import { handleR2AudioUpload } from '../src/r2Audio';
import { SupabasePostgrestStorageBackend } from '../src/supabaseStorage';
import { CloudApiError, type WorkerEnv } from '../src/types';
import { InMemoryR2Bucket } from './inMemoryR2';
import {
  buildValidOggOpus,
  buildValidWavFixture,
  generateTestEs256PrivateJwkJson,
  SqliteD1TestDatabase,
} from './d1Harness';

const FIXED_NOW = 1_796_050_000_000;

function encodeBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

describe('Model Catalog (/v1/models), WAV+OGG Streaming Synthesis, Rate Limits, Quotas, R2 Delete & Supabase Backend', () => {
  test('GET /v1/models is public read-only, auth-aware, fails closed on bad token, and enforces model allowlist on /v1/synthesis/:action', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const loggedLines: string[] = [];
    const worker = createCloudBackboneWorker({
      clock: () => FIXED_NOW,
      logSink: (line) => loggedLines.push(line),
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        verbatimTranscript: 'Hello from Flash Lite',
                        answerMd: null,
                        citations: [],
                        mutations: [],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    const privateJwkJson = await generateTestEs256PrivateJwkJson('models-kid-1');
    const env: WorkerEnv = {
      DB: db,
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ALLOWED_ORIGINS: 'https://app.keyleaf.dev',
      GEMINI_API_KEY: 'secret-never-log-this-value',
    };

    try {
      // 1. Unauthenticated GET /v1/models -> 200 with sole enabled default gemini-3.1-flash-lite
      const pubRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/models', {
          headers: { Origin: 'https://app.keyleaf.dev' },
        }),
        env,
      );
      expect(pubRes.status).toBe(200);
      expect(pubRes.headers.get('cache-control')).toBe('no-store');
      const pubCatalog = (await pubRes.json()) as {
        defaultFastModel: string;
        defaultDeepModel: string;
        defaultFastModelId: string;
        defaultDeepModelId: string;
        serverModeAvailable: boolean;
        byokAllowed: boolean;
        authenticated: boolean;
        models: Array<{ id: string; provider: string; isDefaultFast: boolean; isDefaultDeep: boolean }>;
      };
      expect(pubCatalog.authenticated).toBe(false);
      expect(pubCatalog.serverModeAvailable).toBe(true);
      expect(pubCatalog.byokAllowed).toBe(true);
      expect(pubCatalog.defaultFastModel).toBe('gemini-3.1-flash-lite');
      expect(pubCatalog.defaultDeepModel).toBe('gemini-3.1-flash-lite');
      expect(pubCatalog.defaultFastModelId).toBe('gemini-3.1-flash-lite');
      expect(pubCatalog.defaultDeepModelId).toBe('gemini-3.1-flash-lite');
      expect(pubCatalog.models.map((m) => m.id)).toEqual(['gemini-3.1-flash-lite']);

      // 2. Malformed Authorization header on GET /v1/models fails closed with 401!
      const badAuthModels = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/models', {
          headers: { Authorization: 'Bearer not-a-valid-jwt' },
        }),
        env,
      );
      expect(badAuthModels.status).toBe(401);

      // 3. Authenticated GET /v1/models returns authenticated: true + userQuota
      const reg = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: 'learner@keyleaf.dev',
              password: 'LearnerPassword!2026',
            }),
          }),
          env,
        )
      ).json()) as { accessToken: string };

      const authModelsRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/models', {
          headers: { Authorization: `Bearer ${reg.accessToken}` },
        }),
        env,
      );
      expect(authModelsRes.status).toBe(200);
      const authCatalog = (await authModelsRes.json()) as {
        authenticated: boolean;
        userQuota?: { monthlyRequestLimit: number; monthlyRequestsUsed: number };
      };
      expect(authCatalog.authenticated).toBe(true);
      expect(authCatalog.userQuota?.monthlyRequestLimit).toBe(2000);

      // 4. Synthesis allowlist rejects disabled model (MODEL_DISABLED) & unlisted model (MODEL_NOT_AVAILABLE)
      await db
        .prepare(
          `INSERT INTO ai_models (
             id, display_name, provider, tier, roles_json, enabled,
             supports_audio, supports_native_ogg, supports_streaming, priority,
             max_context_tokens, input_cost_per_1m_usd, output_cost_per_1m_usd,
             description, is_default_fast, is_default_deep, created_at, updated_at
           ) VALUES (
             'gemini-disabled-test', 'Gemini Disabled Test', 'gemini', 'deep', '["deep"]', 0,
             1, 1, 1, 30, 1048576, 1.0, 5.0, 'Disabled test model', 0, 0, 1765450000000, 1765450000000
           )`,
        )
        .run();
      clearModelsCatalogCache(db);

      const disabledModelRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${reg.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lectureId: 'lec-1',
            model: 'gemini-disabled-test',
            existingBlocks: [],
          }),
        }),
        env,
      );
      expect(disabledModelRes.status).toBe(400);
      expect(((await disabledModelRes.json()) as { error: { code: string } }).error.code).toBe(
        'MODEL_DISABLED',
      );

      const unknownModelRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${reg.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lectureId: 'lec-1',
            model: 'rogue-unlisted-model',
            existingBlocks: [],
          }),
        }),
        env,
      );
      expect(unknownModelRes.status).toBe(400);
      expect(((await unknownModelRes.json()) as { error: { code: string } }).error.code).toBe(
        'MODEL_NOT_AVAILABLE',
      );

      // 5. Enabled model succeeds with WAV audio passthrough and records token usage!
      const wavB64 = encodeBase64(buildValidWavFixture(128));
      const synOkRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/chunk_synthesis', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${reg.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lectureId: 'lec-1',
            audioWavBase64: wavB64,
            existingBlocks: [],
          }),
        }),
        env,
      );
      expect(synOkRes.status).toBe(200);
      const synBody = (await synOkRes.json()) as {
        model: string;
        audioDeliveryMode: string;
        usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
      };
      expect(synBody.model).toBe('gemini-3.1-flash-lite');
      expect(synBody.audioDeliveryMode).toBe('wav_passthrough');
      expect(synBody.usage?.totalTokens).toBe(150);

      // Structured observability logs contain requestId & route, NEVER secrets or Authorization tokens
      expect(loggedLines.length).toBeGreaterThan(0);
      const allLogs = loggedLines.join('\n');
      expect(allLogs).not.toContain('secret-never-log-this-value');
      expect(allLogs).not.toContain(reg.accessToken);
      const parsedLog = JSON.parse(loggedLines[loggedLines.length - 1]!) as {
        requestId: string;
        route: string;
        status: number;
      };
      expect(parsedLog.requestId.length).toBeGreaterThan(10);
      expect(parsedLog.route).toBe('/v1/synthesis/chunk_synthesis');
      expect(parsedLog.status).toBe(200);
    } finally {
      db.close();
    }
  });

  test('NoteSynthesisModule streams progressive Gemini upstream SSE, protects user_locked blocks, and enforces WAV validation caps', async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"verbatimTranscript":"Progressive SSE",' }] } }] })}\n\n`,
      `data: ${JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '"mutations":[{"type":"update","block":{"id":"blk-locked","type":"paragraph","contentMd":"tamper"}},{"type":"insert","afterBlockId":null,"block":{"id":"blk-new","type":"bullet","contentMd":"Fresh point"}}]}',
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 25, totalTokenCount: 65 },
      })}\n\n`,
    ];

    const module = new NoteSynthesisModule({
      geminiApiKey: 'test-gemini-placeholder',
      fetchFn: (async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of sseChunks) controller.enqueue(encoder.encode(c));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as typeof fetch,
    });

    let completedTokens = 0;
    const streamRes = await module.synthesizeStream(
      {
        action: 'chunk_synthesis',
        lectureId: 'lec-sse-1',
        audioWavBase64: encodeBase64(buildValidWavFixture(64)),
        existingBlocks: [
          {
            id: 'blk-locked',
            sortKey: 'V',
            type: 'paragraph',
            contentMd: 'User locked text',
            status: 'user_locked',
          },
        ],
      },
      (res) => {
        completedTokens = res.usage?.totalTokens ?? 0;
      },
    );

    const text = await streamRes.text();
    expect(text).toContain('event: status');
    expect(text).toContain('event: delta');
    expect(text).toContain('event: transcript');
    expect(text).toContain('event: mutations');
    expect(text).toContain('"skippedLockedBlockIds":["blk-locked"]');
    expect(text).toContain('"blk-new"');
    expect(text).toContain('event: usage');
    expect(text).toContain('event: done');
    expect(completedTokens).toBe(65);

    // Rejects invalid WAV header
    await expect(
      module.synthesize({
        action: 'chunk_synthesis',
        lectureId: 'lec-sse-1',
        audioWavBase64: encodeBase64(new Uint8Array(64)),
        existingBlocks: [],
      }),
    ).rejects.toThrow(CloudApiError);

    // Rejects providing BOTH OggS and WAV simultaneously
    await expect(
      module.synthesize({
        action: 'chunk_synthesis',
        lectureId: 'lec-sse-1',
        audioOggBase64: encodeBase64(buildValidOggOpus(32)),
        audioWavBase64: encodeBase64(buildValidWavFixture(32)),
        existingBlocks: [],
      }),
    ).rejects.toThrow(CloudApiError);
  });

  test('enforces rate limits (429 + Retry-After), monthly quotas (429 QUOTA_EXCEEDED), R2 DELETE, and graceful 503 when R2 unbound', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const bucket = new InMemoryR2Bucket();
    const worker = createCloudBackboneWorker({
      clock: () => FIXED_NOW,
      logSink: () => {},
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"verbatimTranscript":"ok","mutations":[]}' }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    const privateJwkJson = await generateTestEs256PrivateJwkJson('quota-kid-1');
    const envWithR2: WorkerEnv = {
      DB: db,
      R2_AUDIO: bucket,
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'ops@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'OpsPassword!2026',
      GEMINI_API_KEY: 'test-gemini-placeholder',
    };

    try {
      const admin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'ops@keyleaf.dev', password: 'OpsPassword!2026' }),
          }),
          envWithR2,
        )
      ).json()) as { accessToken: string };

      const user = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'quota@keyleaf.dev', password: 'QuotaPassword!2026' }),
          }),
          envWithR2,
        )
      ).json()) as { accessToken: string; user: { id: string } };

      // R2 PUT then DELETE /v1/audio/:lectureId
      const ogg = buildValidOggOpus(40);
      const putRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/audio/lec-del-1', {
          method: 'PUT',
          headers: { Authorization: `Bearer ${user.accessToken}`, 'Content-Type': 'audio/ogg' },
          body: ogg as BodyInit,
        }),
        envWithR2,
      );
      expect(putRes.status).toBe(201);

      const delRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/audio/lec-del-1', {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${user.accessToken}` },
        }),
        envWithR2,
      );
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as { deleted: boolean }).deleted).toBe(true);

      // Unbound R2 returns graceful 503 STORAGE_UNAVAILABLE
      const envNoR2: WorkerEnv = { ...envWithR2, R2_AUDIO: undefined };
      const noR2Res = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/audio/lec-del-1', {
          method: 'GET',
          headers: { Authorization: `Bearer ${user.accessToken}` },
        }),
        envNoR2,
      );
      expect(noR2Res.status).toBe(503);
      expect(((await noR2Res.json()) as { error: { code: string } }).error.code).toBe(
        'STORAGE_UNAVAILABLE',
      );

      // Tighten user monthlyRequestLimit to 1 -> 1st succeeds, 2nd returns 429 QUOTA_EXCEEDED
      await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${user.user.id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${admin.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ quotas: { monthlyRequestLimit: 1 } }),
        }),
        envWithR2,
      );

      const syn1 = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lectureId: 'lec-q1', existingBlocks: [] }),
        }),
        envWithR2,
      );
      expect(syn1.status).toBe(200);

      const syn2 = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lectureId: 'lec-q1', existingBlocks: [] }),
        }),
        envWithR2,
      );
      expect(syn2.status).toBe(429);
      expect(((await syn2.json()) as { error: { code: string } }).error.code).toBe(
        'QUOTA_EXCEEDED',
      );

      // Tighten rate limit synthesisPerMin to 1 & raise quota -> triggers 429 RATE_LIMITED + Retry-After
      await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/system/config', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${admin.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ rateLimits: { synthesisPerMin: 1 } }),
        }),
        envWithR2,
      );
      await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${user.user.id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${admin.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ quotas: { monthlyRequestLimit: 100 } }),
        }),
        envWithR2,
      );

      const rlRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lectureId: 'lec-q1', existingBlocks: [] }),
        }),
        envWithR2,
      );
      expect(rlRes.status).toBe(429);
      expect(rlRes.headers.get('retry-after')).not.toBeNull();
      expect(((await rlRes.json()) as { error: { code: string } }).error.code).toBe('RATE_LIMITED');
    } finally {
      db.close();
    }
  });

  test('SupabasePostgrestStorageBackend forwards caller JWT + apikey to PostgREST RPCs with redirect:error and blocks SSRF URLs', async () => {
    expect(
      () =>
        new SupabasePostgrestStorageBackend({
          supabaseUrl: 'http://127.0.0.1:54321',
          anonKey: 'anon-placeholder',
        }),
    ).toThrow(CloudApiError);

    const captured: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = [];
    const backend = new SupabasePostgrestStorageBackend({
      supabaseUrl: 'https://demo-proj.supabase.co',
      anonKey: 'anon-key-placeholder',
      userBearerToken: 'caller-jwt-placeholder',
      fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        captured.push({
          url,
          headers: (init?.headers ?? {}) as Record<string, string>,
          redirect: init?.redirect,
        });
        if (url.includes('/rpc/apply_sync_op')) {
          return new Response(
            JSON.stringify([
              { outcome: 'APPLIED', server_seq: 42, revision: 1, conflict_reason: null, needs_rebalance: false },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify([
            { rebalance_epoch: 2, server_seq: 43, updated_count: 3, key_map: { 'b-1': '0001V' } },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const applied = await backend.applyOp('11111111-1111-4111-8111-111111111111', {
      clientOpId: 'supa-op-1',
      lectureId: 'lec-1',
      entityId: 'b-1',
      opKind: 'insert_block',
      actor: 'user',
      payload: { sortKey: 'V', contentMd: 'Hello Supabase' },
    });
    expect(applied.outcome).toBe('APPLIED');
    expect(applied.serverSeq).toBe(42);
    expect(captured[0]?.url).toBe('https://demo-proj.supabase.co/rest/v1/rpc/apply_sync_op');
    expect(captured[0]?.headers['Authorization']).toBe('Bearer caller-jwt-placeholder');
    expect(captured[0]?.headers['apikey']).toBe('anon-key-placeholder');
    expect(captured[0]?.redirect).toBe('error');

    const rebal = await backend.rebalanceLecture('11111111-1111-4111-8111-111111111111', 'lec-1');
    expect(rebal.rebalanceEpoch).toBe(2);
    expect(rebal.serverSeq).toBe(43);
  });

  test('hydrates external Supabase JWT users on tenant routes to enforce quotas and fails closed for deleted local users', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const bucket = new InMemoryR2Bucket();
    const extKeys = await generateEs256KeyPair('ext-kid-1');
    const extIssuer = 'https://ext-proj.supabase.co/auth/v1';

    const worker = createCloudBackboneWorker({
      clock: () => FIXED_NOW,
      jwksResolver: async () => ({ keys: [extKeys.publicJwk] }),
      logSink: () => {},
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"verbatimTranscript":"ext ok","mutations":[]}' }] } }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    const privateJwkJson = await generateTestEs256PrivateJwkJson('ext-local-kid');
    const env: WorkerEnv = {
      DB: db,
      R2_AUDIO: bucket,
      SUPABASE_ISSUER: extIssuer,
      SUPABASE_AUDIENCE: 'authenticated',
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'ops@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'OpsPassword!2026',
      GEMINI_API_KEY: 'test-gemini-placeholder',
    };

    try {
      // Lower default user quota to 1 request/month via admin config before external user arrives.
      const adminLogin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'ops@keyleaf.dev', password: 'OpsPassword!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string };

      await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/system/config', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminLogin.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ defaultUserQuotas: { monthlyRequestLimit: 1 } }),
        }),
        env,
      );

      // Brand-new external Supabase JWT user calls /v1/synthesis/polish directly (never called /v1/auth/me).
      const extUserId = '55555555-5555-4555-8555-555555555555';
      const nowSec = Math.floor(FIXED_NOW / 1000);
      const extJwt = await signEs256Jwt(
        {
          iss: extIssuer,
          aud: 'authenticated',
          sub: extUserId,
          email: 'ext-user@example.com',
          role: 'authenticated',
          iat: nowSec - 5,
          exp: nowSec + 3600,
        },
        extKeys,
      );

      const firstSyn = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${extJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lectureId: 'lec-ext-1', existingBlocks: [] }),
        }),
        env,
      );
      expect(firstSyn.status).toBe(200);

      // Second request MUST be blocked with 429 QUOTA_EXCEEDED (user was auto-hydrated & usage tracked!).
      const secondSyn = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${extJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lectureId: 'lec-ext-1', existingBlocks: [] }),
        }),
        env,
      );
      expect(secondSyn.status).toBe(429);
      expect(((await secondSyn.json()) as { error: { code: string } }).error.code).toBe('QUOTA_EXCEEDED');

      // Deleted local Worker-native user fails closed with 401 AUTH_REQUIRED on tenant & /v1/auth/me routes.
      const localReg = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'temp@keyleaf.dev', password: 'TempPassword!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string; user: { id: string } };

      await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${localReg.user.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminLogin.accessToken}` },
        }),
        env,
      );

      const deletedSync = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/sync/ops?afterSeq=0&limit=10', {
          headers: { Authorization: `Bearer ${localReg.accessToken}` },
        }),
        env,
      );
      expect(deletedSync.status).toBe(401);

      const deletedMe = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/me', {
          headers: { Authorization: `Bearer ${localReg.accessToken}` },
        }),
        env,
      );
      expect(deletedMe.status).toBe(401);
    } finally {
      db.close();
    }
  });

  test('DR billing/quota regressions: CRITICAL-02 zero-quota enforcement, HIGH-02 parallel TOCTOU + SSE cancel billing, HIGH-06 Supabase fail-closed, MEDIUM-06 rollover/overwrite/rollback', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    let now = FIXED_NOW;
    const bucket = new InMemoryR2Bucket(() => now);
    const privateJwkJson = await generateTestEs256PrivateJwkJson('billing-kid');
    const pendingBg: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pendingBg.push(promise);
      },
    };

    const encoder = new TextEncoder();
    let streamMode = false;
    let failUpstream = false;
    const worker = createCloudBackboneWorker({
      clock: () => now,
      logSink: () => {},
      fetchFn: (async () => {
        if (failUpstream) {
          return new Response('Upstream outage', { status: 502 });
        }
        if (streamMode) {
          const sse = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"verbatimTranscript":"Partial before disconnect","mutations":[]}' }] } }] })}\n\n`,
                ),
              );
              // Keep stream open so client cancel happens mid-stream!
            },
          });
          return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"verbatimTranscript":"ok","mutations":[]}' }] } }],
            usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 15, totalTokenCount: 40 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const env: WorkerEnv = {
      DB: db,
      R2_AUDIO: bucket,
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'billing-admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'BillingAdmin!2026',
      GEMINI_API_KEY: 'test-gemini-placeholder',
    };

    try {
      const admin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'billing-admin@keyleaf.dev', password: 'BillingAdmin!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string };

      const user = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'race-user@keyleaf.dev', password: 'RaceUser!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string; user: { id: string } };

      // CRITICAL-02: Setting monthlyRequestLimit = 0 and r2StorageLimitBytes = 0 enforces ZERO allowance (never unlimited!).
      await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${user.user.id}`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${admin.accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ quotas: { monthlyRequestLimit: 0, r2StorageLimitBytes: 0 } }),
        }),
        env,
      );

      const zeroQuotaSyn = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ lectureId: 'lec-z', existingBlocks: [] }),
        }),
        env,
      );
      expect(zeroQuotaSyn.status).toBe(429);

      const zeroStoragePut = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/audio/lec-z', {
          method: 'PUT',
          headers: { Authorization: `Bearer ${user.accessToken}`, 'Content-Type': 'audio/ogg' },
          body: buildValidOggOpus(40) as BodyInit,
        }),
        env,
      );
      expect(zeroStoragePut.status).toBe(413);

      // HIGH-02: Parallel TOCTOU burst — 5 concurrent requests with monthlyRequestLimit = 1 -> ONLY 1 succeeds!
      await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${user.user.id}`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${admin.accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ quotas: { monthlyRequestLimit: 1 } }),
        }),
        env,
      );

      const burstStatuses = await Promise.all(
        Array.from({ length: 5 }, () =>
          worker
            .fetch(
              new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${user.accessToken}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ lectureId: 'lec-burst', existingBlocks: [] }),
              }),
              env,
              ctx,
            )
            .then((r) => r.status),
        ),
      );
      await Promise.all(pendingBg.splice(0));
      expect(burstStatuses.filter((s) => s === 200)).toHaveLength(1);
      expect(burstStatuses.filter((s) => s === 429)).toHaveLength(4);

      // MEDIUM-06: Monthly quota auto-rollover after 30 days resets usage automatically!
      now += 31 * 86_400_000;
      const reLoginUser = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'race-user@keyleaf.dev', password: 'RaceUser!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string };
      const reLoginAdmin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'billing-admin@keyleaf.dev', password: 'BillingAdmin!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string };
      const freshUserToken = reLoginUser.accessToken;
      const freshAdminToken = reLoginAdmin.accessToken;

      const rolledMe = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/me', {
            headers: { Authorization: `Bearer ${freshUserToken}` },
          }),
          env,
        )
      ).json()) as { usage: { monthlyRequestsUsed: number; monthlyTokensUsed: number } };
      expect(rolledMe.usage.monthlyRequestsUsed).toBe(0);
      expect(rolledMe.usage.monthlyTokensUsed).toBe(0);

      // HIGH-02: Pre-token upstream 502 failure refunds the reserved monthly request slot!
      failUpstream = true;
      const upstreamFailRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${freshUserToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lectureId: 'lec-refund', existingBlocks: [] }),
        }),
        env,
        ctx,
      );
      failUpstream = false;
      expect(upstreamFailRes.status).toBe(502);
      const afterRefundMe = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/me', {
            headers: { Authorization: `Bearer ${freshUserToken}` },
          }),
          env,
        )
      ).json()) as { usage: { monthlyRequestsUsed: number } };
      expect(afterRefundMe.usage.monthlyRequestsUsed).toBe(0);

      // HIGH-02: Aborting an SSE stream after receiving delta text STILL accounts request + tokens!
      streamMode = true;
      const sseRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/polish', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${freshUserToken}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: JSON.stringify({ lectureId: 'lec-abort', existingBlocks: [] }),
        }),
        env,
        ctx,
      );
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      await reader.read(); // status frame
      await reader.read(); // delta frame
      await reader.cancel(); // abrupt client disconnect before event: done!
      await Promise.all(pendingBg.splice(0));

      const afterAbortMe = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/me', {
            headers: { Authorization: `Bearer ${freshUserToken}` },
          }),
          env,
        )
      ).json()) as { usage: { monthlyRequestsUsed: number; monthlyTokensUsed: number } };
      expect(afterAbortMe.usage.monthlyRequestsUsed).toBe(1);
      expect(afterAbortMe.usage.monthlyTokensUsed).toBeGreaterThan(0);

      // MEDIUM-06: Overwriting an existing lecture audio file subtracts replaced bytes (no quota overcount!).
      const ogg80 = buildValidOggOpus(80);
      await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${user.user.id}`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${freshAdminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ quotas: { r2StorageLimitBytes: ogg80.byteLength + 10 } }),
        }),
        env,
      );
      const firstUpload = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/audio/lec-overwrite', {
          method: 'PUT',
          headers: { Authorization: `Bearer ${freshUserToken}`, 'Content-Type': 'audio/ogg' },
          body: ogg80 as BodyInit,
        }),
        env,
      );
      expect(firstUpload.status).toBe(201);

      const secondOverwrite = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/audio/lec-overwrite', {
          method: 'PUT',
          headers: { Authorization: `Bearer ${freshUserToken}`, 'Content-Type': 'audio/ogg' },
          body: ogg80 as BodyInit,
        }),
        env,
      );
      expect(secondOverwrite.status).toBe(201);

      // MEDIUM-06: Fresh R2 upload rolls back R2 object if onUploaded metadata write throws!
      const rollbackBucket = new InMemoryR2Bucket(() => now);
      await expect(
        handleR2AudioUpload(
          new Request('https://api.keyleaf.dev/v1/audio/lec-rb', {
            method: 'PUT',
            headers: { 'Content-Type': 'audio/ogg' },
            body: buildValidOggOpus(32) as BodyInit,
          }),
          rollbackBucket,
          user.user.id,
          'lec-rb',
          {
            onUploaded: async () => {
              throw new Error('simulated D1 failure');
            },
          },
        ),
      ).rejects.toThrow('simulated D1 failure');
      expect(rollbackBucket.listKeys()).toEqual([]);

      // HIGH-06: SupabasePostgrestStorageBackend fails closed when userBearerToken is absent (never falls back to serviceRoleKey!).
      const noJwtBackend = new SupabasePostgrestStorageBackend({
        supabaseUrl: 'https://demo-proj.supabase.co',
        anonKey: 'anon-placeholder',
        serviceRoleKey: 'service-role-must-not-be-used',
        fetchFn: (async () => {
          throw new Error('fetch must not be called without userBearerToken');
        }) as typeof fetch,
      });
      await expect(
        noJwtBackend.rebalanceLecture('11111111-1111-4111-8111-111111111111', 'lec-1'),
      ).rejects.toThrow(CloudApiError);
    } finally {
      db.close();
    }
  });
});
