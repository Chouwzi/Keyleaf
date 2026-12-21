import { describe, expect, test } from 'bun:test';
import { createCloudBackboneWorker } from '../src/index';
import {
  DEFAULT_DEEP_MODEL_ID,
  estimateDetailedUsageCostUsd,
  estimateUsageCostUsd,
} from '../src/modelCatalog';
import { NoteSynthesisModule } from '../src/noteSynthesis';
import type {
  AdminCachePurgeResult,
  AdminUsageSummaryResponse,
  AdminUsageUserDetailResponse,
  AdminUsageUsersResponse,
  ExecutionContextLike,
  WorkerEnv,
} from '../src/types';
import {
  buildValidOggOpus,
  generateTestEs256PrivateJwkJson,
  SqliteD1TestDatabase,
} from './d1Harness';
import { InMemoryR2Bucket } from './inMemoryR2';

const BASE_NOW = 1_766_000_000_000;

function jsonReq(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request {
  const mergedHeaders: Record<string, string> = { ...headers };
  if (body !== undefined) {
    mergedHeaders['Content-Type'] = 'application/json';
  }
  return new Request(url, {
    method,
    headers: mergedHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function buildTestWorkerEnv(db: SqliteD1TestDatabase, privateJwk: string): WorkerEnv {
  return {
    DB: db,
    R2_AUDIO: new InMemoryR2Bucket(),
    ENVIRONMENT: 'test',
    AUTH_JWT_PRIVATE_JWK: privateJwk,
    ADMIN_BOOTSTRAP_EMAIL: 'usage-admin@keyleaf.dev',
    ADMIN_BOOTSTRAP_PASSWORD: 'UsageAdmin!2026',
    GEMINI_API_KEY: 'test-gemini-placeholder',
  };
}

function buildGeminiTextResponse(
  payload: Record<string, unknown>,
  usageMetadata: Record<string, number>,
): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
      usageMetadata,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

async function setupAdminAndUsers(params: {
  worker: ReturnType<typeof createCloudBackboneWorker>;
  env: WorkerEnv;
  ctx: ExecutionContextLike;
  users: Array<{ email: string; password: string; displayName: string }>;
}) {
  const adminLoginRes = await params.worker.fetch(
    jsonReq('https://api.keyleaf.dev/v1/auth/login', 'POST', {
      email: 'usage-admin@keyleaf.dev',
      password: 'UsageAdmin!2026',
    }),
    params.env,
    params.ctx,
  );
  expect(adminLoginRes.status).toBe(200);
  const admin = (await adminLoginRes.json()) as { accessToken: string; user: { id: string } };

  const registered: Array<{ accessToken: string; user: { id: string; email: string } }> = [];
  for (const u of params.users) {
    const res = await params.worker.fetch(
      jsonReq('https://api.keyleaf.dev/v1/auth/register', 'POST', u),
      params.env,
      params.ctx,
    );
    expect(res.status).toBe(201);
    registered.push(
      (await res.json()) as { accessToken: string; user: { id: string; email: string } },
    );
  }
  return { admin, users: registered };
}

describe('Token Parsing, Cache-Aware Costing, Tenant-Isolated Server Cache & Admin Usage Analytics', () => {
  test('parses Gemini cached/thought tokens (JSON + SSE) & OpenAI cached/reasoning tokens without double-billing', async () => {
    // 1. Gemini non-streaming: promptTokenCount=2000 (1500 cached), candidates=400, thoughts=300, total=2700
    const geminiJsonMod = new NoteSynthesisModule({
      geminiApiKey: 'test-key',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        verbatimTranscript: '',
                        answerMd: 'Master Theorem resolves to O(n log n).',
                        citations: [],
                        mutations: [],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 2000,
              cachedContentTokenCount: 1500,
              candidatesTokenCount: 400,
              thoughtsTokenCount: 300,
              totalTokenCount: 2700,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
      clock: () => BASE_NOW,
    });

    const gemRes = await geminiJsonMod.synthesize({
      action: 'ask',
      lectureId: 'lec-tok-1',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      question: 'Explain Master Theorem',
      existingBlocks: [],
    });
    expect(gemRes.usage?.inputTokens).toBe(2000);
    expect(gemRes.usage?.cachedInputTokens).toBe(1500);
    expect(gemRes.usage?.outputTokens).toBe(400);
    expect(gemRes.usage?.thoughtTokens).toBe(300);
    expect(gemRes.usage?.totalTokens).toBe(2700);
    expect(gemRes.usage?.cacheStatus).toBe('prompt_hit');
    expect(gemRes.usage?.tokensSaved).toBe(1500);

    // 2. Gemini SSE stream parses cachedContentTokenCount & thoughtsTokenCount cleanly
    const ssePayload = [
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"answerMd":"OK",' }] } }] })}\n\n`,
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: '"verbatimTranscript":"","citations":[],"mutations":[]}' }] } }],
        usageMetadata: {
          promptTokenCount: 1200,
          cachedContentTokenCount: 800,
          candidatesTokenCount: 150,
          thoughtsTokenCount: 250,
          totalTokenCount: 1600,
        },
      })}\n\n`,
    ].join('');
    let streamedResult: Awaited<ReturnType<NoteSynthesisModule['synthesize']>> | null = null;
    const geminiSseMod = new NoteSynthesisModule({
      geminiApiKey: 'test-key',
      fetchFn: (async () =>
        new Response(ssePayload, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })) as typeof fetch,
      clock: () => BASE_NOW,
    });
    const sseRes = await geminiSseMod.synthesizeStream(
      {
        action: 'ask',
        lectureId: 'lec-tok-2',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        question: 'Summarize',
        existingBlocks: [],
      },
      (res) => {
        streamedResult = res;
      },
    );
    await sseRes.text();
    expect(streamedResult).not.toBeNull();
    expect(streamedResult!.usage?.cachedInputTokens).toBe(800);
    expect(streamedResult!.usage?.thoughtTokens).toBe(250);
    expect(streamedResult!.usage?.totalTokens).toBe(1600);
    expect(streamedResult!.usage?.cacheStatus).toBe('prompt_hit');

    // 3. OpenAI Chat: completion_tokens=500 ALREADY includes reasoning_tokens=200 -> split to output=300, thought=200
    const openAiMod = new NoteSynthesisModule({
      openaiApiKey: 'test-openai-key',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verbatimTranscript: '',
                    answerMd: 'OpenAI reasoning reply',
                    citations: [],
                    mutations: [],
                  }),
                },
              },
            ],
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 500,
              total_tokens: 1500,
              prompt_tokens_details: { cached_tokens: 600 },
              completion_tokens_details: { reasoning_tokens: 200 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
      clock: () => BASE_NOW,
    });
    const oaiRes = await openAiMod.synthesize({
      action: 'ask',
      lectureId: 'lec-tok-3',
      provider: 'openai_chat_input_audio',
      model: 'gpt-4o-audio-preview',
      question: 'Why?',
      existingBlocks: [],
    });
    expect(oaiRes.usage?.inputTokens).toBe(1000);
    expect(oaiRes.usage?.cachedInputTokens).toBe(600);
    expect(oaiRes.usage?.outputTokens).toBe(300);
    expect(oaiRes.usage?.thoughtTokens).toBe(200);
    expect(oaiRes.usage?.totalTokens).toBe(1500);
    expect(oaiRes.usage?.cacheStatus).toBe('prompt_hit');

    // 4. Cache-aware cost estimation: Gemini (0.25x cached input + thoughts at output rate) vs OpenAI (0.5x cached input, no reasoning double-bill)
    const gemCost = estimateDetailedUsageCostUsd(
      { inputCostPer1mUsd: 1.0, outputCostPer1mUsd: 4.0, provider: 'gemini' },
      { inputTokens: 1_000_000, cachedInputTokens: 800_000, outputTokens: 200_000, thoughtTokens: 100_000 },
    );
    // Gross: 1.0 * $1 + 0.3 * $4 = $2.20
    // Net: (0.2 * $1) + (0.8 * $0.25) + (0.3 * $4) = $0.20 + $0.20 + $1.20 = $1.60; Saved: $0.60
    expect(gemCost.grossCostUsd).toBe(2.2);
    expect(gemCost.netCostUsd).toBe(1.6);
    expect(gemCost.costSavedUsd).toBe(0.6);

    const oaiCost = estimateDetailedUsageCostUsd(
      { inputCostPer1mUsd: 2.0, outputCostPer1mUsd: 10.0, provider: 'openai_chat_input_audio' },
      { inputTokens: 1_000_000, cachedInputTokens: 500_000, outputTokens: 300_000, thoughtTokens: 200_000 },
    );
    // Gross: 1.0 * $2 + 0.5 * $10 = $7.00
    // Net: (0.5 * $2) + (0.5 * $1) + (0.5 * $10) = $6.50; Saved: $0.50 (total output=300k+200k=500k, NOT double-billed!)
    expect(oaiCost.grossCostUsd).toBe(7);
    expect(oaiCost.netCostUsd).toBe(6.5);
    expect(oaiCost.costSavedUsd).toBe(0.5);
    expect(
      estimateUsageCostUsd(
        { inputCostPer1mUsd: 2.0, outputCostPer1mUsd: 10.0, provider: 'openai_chat_input_audio' },
        1_000_000,
        300_000,
        { cachedInputTokens: 500_000, thoughtTokens: 200_000 },
      ),
    ).toBe(6.5);
  });

  test('enforces tenant-isolated server synthesis cache (HIT/MISS, SSE HIT, no-cache bypass, TTL expiry, admin toggle)', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwk = await generateTestEs256PrivateJwkJson('cache-test-1');
    let now = BASE_NOW;
    let upstreamCalls = 0;
    const pendingBg: Promise<unknown>[] = [];
    const ctx: ExecutionContextLike = { waitUntil: (p) => pendingBg.push(p) };
    const flushBg = async () => {
      await Promise.all(pendingBg.splice(0));
    };

    const worker = createCloudBackboneWorker({
      clock: () => now,
      logSink: () => undefined,
      fetchFn: (async () => {
        upstreamCalls += 1;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        verbatimTranscript: '',
                        answerMd: `Cached Answer #${upstreamCalls}`,
                        citations: [{ label: 'Def 1', blockId: 'blk-1', audioStartMs: 1000 }],
                        mutations: [],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 2000,
              cachedContentTokenCount: 1000,
              candidatesTokenCount: 400,
              thoughtsTokenCount: 300,
              totalTokenCount: 2700,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const env: WorkerEnv = {
      DB: db,
      R2_AUDIO: new InMemoryR2Bucket(),
      ENVIRONMENT: 'test',
      AUTH_JWT_PRIVATE_JWK: privateJwk,
      ADMIN_BOOTSTRAP_EMAIL: 'usage-admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'UsageAdmin!2026',
      GEMINI_API_KEY: 'test-gemini-placeholder',
    };

    try {
      const { admin, users } = await setupAdminAndUsers({
        worker,
        env,
        ctx,
        users: [
          { email: 'alice@keyleaf.dev', password: 'AlicePassword!2026', displayName: 'Alice' },
          { email: 'bob@keyleaf.dev', password: 'BobPassword!2026', displayName: 'Bob' },
        ],
      });
      const [alice, bob] = users as [
        { accessToken: string; user: { id: string; email: string } },
        { accessToken: string; user: { id: string; email: string } },
      ];

      const askPayload = {
        lectureId: 'lec-cache-1',
        question: 'What is Dijkstra invariant?',
        existingBlocks: [
          {
            id: 'blk-1',
            sortKey: 'V',
            type: 'paragraph',
            status: 'stable',
            contentMd: 'Dijkstra greedily relaxes shortest paths with non-negative weights.',
          },
        ],
      };

      // 1. Alice Call #1 -> MISS (calls upstream once, populates synthesis_cache)
      const res1 = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askPayload, {
          Authorization: `Bearer ${alice.accessToken}`,
        }),
        env,
        ctx,
      );
      await flushBg();
      expect(res1.status).toBe(200);
      expect(res1.headers.get('x-keyleaf-cache')).toBe('MISS');
      const body1 = (await res1.json()) as { answerMd: string; usage: { totalTokens: number; cachedInputTokens: number; thoughtTokens: number; cacheStatus: string } };
      expect(body1.answerMd).toBe('Cached Answer #1');
      expect(body1.usage.totalTokens).toBe(2700);
      expect(body1.usage.cachedInputTokens).toBe(1000);
      expect(body1.usage.thoughtTokens).toBe(300);
      expect(body1.usage.cacheStatus).toBe('prompt_hit');
      expect(upstreamCalls).toBe(1);

      // 2. Alice Call #2 -> SERVER HIT (0 upstream calls, 0 upstream tokens charged, 2700 tokens saved!)
      const res2 = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askPayload, {
          Authorization: `Bearer ${alice.accessToken}`,
        }),
        env,
        ctx,
      );
      await flushBg();
      expect(res2.status).toBe(200);
      expect(res2.headers.get('x-keyleaf-cache')).toBe('HIT');
      const body2 = (await res2.json()) as { answerMd: string; usage: { totalTokens: number; tokensSaved: number; cacheStatus: string } };
      expect(body2.answerMd).toBe('Cached Answer #1');
      expect(body2.usage.cacheStatus).toBe('server_hit');
      expect(body2.usage.totalTokens).toBe(0);
      expect(body2.usage.tokensSaved).toBe(2700);
      expect(upstreamCalls).toBe(1);

      // Verify Alice monthly counters: 2 requests counted (anti-abuse), 2700 upstream tokens (not 5400!), 3700 cached/saved tokens
      const aliceMeRes = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/auth/me', 'GET', undefined, {
          Authorization: `Bearer ${alice.accessToken}`,
        }),
        env,
        ctx,
      );
      const aliceMe = (await aliceMeRes.json()) as {
        usage: { monthlyRequestsUsed: number; monthlyTokensUsed: number; monthlyCachedTokensUsed: number };
      };
      expect(aliceMe.usage.monthlyRequestsUsed).toBe(2);
      expect(aliceMe.usage.monthlyTokensUsed).toBe(2700);
      expect(aliceMe.usage.monthlyCachedTokensUsed).toBe(3700);

      // 3. Alice SSE request -> serves HIT as valid text/event-stream without touching upstream
      const sseHitRes = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askPayload, {
          Authorization: `Bearer ${alice.accessToken}`,
          Accept: 'text/event-stream',
        }),
        env,
        ctx,
      );
      await flushBg();
      expect(sseHitRes.status).toBe(200);
      expect(sseHitRes.headers.get('x-keyleaf-cache')).toBe('HIT');
      expect(sseHitRes.headers.get('content-type')).toContain('text/event-stream');
      const sseText = await sseHitRes.text();
      expect(sseText).toContain('Cached Answer #1');
      expect(sseText).toContain('"cacheStatus":"server_hit"');
      expect(upstreamCalls).toBe(1);

      // 4. Cache-Control: no-cache bypasses cache -> hits upstream
      const bypassRes = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askPayload, {
          Authorization: `Bearer ${alice.accessToken}`,
          'Cache-Control': 'no-cache',
        }),
        env,
        ctx,
      );
      await flushBg();
      expect(bypassRes.status).toBe(200);
      expect(bypassRes.headers.get('x-keyleaf-cache')).toBeNull();
      expect(upstreamCalls).toBe(2);

      // 5. Strict Cross-Tenant Isolation: Bob sending IDENTICAL payload MUST NOT get Alice's cached entry
      const bobRes = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askPayload, {
          Authorization: `Bearer ${bob.accessToken}`,
        }),
        env,
        ctx,
      );
      await flushBg();
      expect(bobRes.status).toBe(200);
      expect(bobRes.headers.get('x-keyleaf-cache')).toBe('MISS');
      const bobBody = (await bobRes.json()) as { answerMd: string };
      expect(bobBody.answerMd).toBe('Cached Answer #3');
      expect(upstreamCalls).toBe(3);

      // 6. TTL expiry (advance past default 3600s) -> Alice misses & refreshes
      now += 3601 * 1000;
      const freshAliceLogin = (await (
        await worker.fetch(
          jsonReq('https://api.keyleaf.dev/v1/auth/login', 'POST', {
            email: 'alice@keyleaf.dev',
            password: 'AlicePassword!2026',
          }),
          env,
          ctx,
        )
      ).json()) as { accessToken: string };
      const freshAdminLogin = (await (
        await worker.fetch(
          jsonReq('https://api.keyleaf.dev/v1/auth/login', 'POST', {
            email: 'usage-admin@keyleaf.dev',
            password: 'UsageAdmin!2026',
          }),
          env,
          ctx,
        )
      ).json()) as { accessToken: string };

      const expiredMissRes = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askPayload, {
          Authorization: `Bearer ${freshAliceLogin.accessToken}`,
        }),
        env,
        ctx,
      );
      await flushBg();
      expect(expiredMissRes.status).toBe(200);
      expect(expiredMissRes.headers.get('x-keyleaf-cache')).toBe('MISS');
      expect(upstreamCalls).toBe(4);

      // 7. Admin config validation & toggle responseCacheEnabled=false
      const badTtlRes = await worker.fetch(
        jsonReq(
          'https://api.keyleaf.dev/v1/admin/system/config',
          'PATCH',
          { features: { responseCacheTtlSec: 15 } },
          { Authorization: `Bearer ${freshAdminLogin.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(badTtlRes.status).toBe(400);

      const disableCacheRes = await worker.fetch(
        jsonReq(
          'https://api.keyleaf.dev/v1/admin/system/config',
          'PATCH',
          { features: { responseCacheEnabled: false, responseCacheTtlSec: 180 } },
          { Authorization: `Bearer ${freshAdminLogin.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(disableCacheRes.status).toBe(200);
      const cfgBody = (await disableCacheRes.json()) as {
        config: { features: { responseCacheEnabled: boolean; responseCacheTtlSec: number } };
      };
      expect(cfgBody.config.features.responseCacheEnabled).toBe(false);
      expect(cfgBody.config.features.responseCacheTtlSec).toBe(180);

      const noCacheWhenDisabled = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askPayload, {
          Authorization: `Bearer ${freshAliceLogin.accessToken}`,
        }),
        env,
        ctx,
      );
      await flushBg();
      expect(noCacheWhenDisabled.status).toBe(200);
      expect(noCacheWhenDisabled.headers.get('x-keyleaf-cache')).toBeNull();
      expect(upstreamCalls).toBe(5);
      expect(admin.user.id).toBeTruthy();
    } finally {
      db.close();
    }
  });

  test('serves /v1/admin/usage/summary, /v1/admin/usage/users (filter/sort/CSV formula guard), /users/:id, and /v1/admin/cache/purge', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwk = await generateTestEs256PrivateJwkJson('usage-admin-1');
    let now = BASE_NOW;
    const pendingBg: Promise<unknown>[] = [];
    const ctx: ExecutionContextLike = { waitUntil: (p) => pendingBg.push(p) };
    const flushBg = async () => {
      await Promise.all(pendingBg.splice(0));
    };

    const worker = createCloudBackboneWorker({
      clock: () => now,
      logSink: () => undefined,
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        verbatimTranscript: 'hello',
                        answerMd: 'Detailed explanation',
                        citations: [],
                        mutations: [],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 4000,
              cachedContentTokenCount: 2000,
              candidatesTokenCount: 600,
              thoughtsTokenCount: 400,
              totalTokenCount: 5000,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    const env: WorkerEnv = {
      DB: db,
      R2_AUDIO: new InMemoryR2Bucket(),
      ENVIRONMENT: 'test',
      AUTH_JWT_PRIVATE_JWK: privateJwk,
      ADMIN_BOOTSTRAP_EMAIL: 'usage-admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'UsageAdmin!2026',
      GEMINI_API_KEY: 'test-gemini-placeholder',
    };

    try {
      const { admin, users } = await setupAdminAndUsers({
        worker,
        env,
        ctx,
        users: [
          {
            email: 'formula-user@keyleaf.dev',
            password: 'FormulaUser!2026',
            displayName: "=CMD|'/C calc'!A0",
          },
          {
            email: 'quiet-user@keyleaf.dev',
            password: 'QuietUser!2026',
            displayName: 'Quiet Student',
          },
        ],
      });
      const [powerUser, quietUser] = users as [
        { accessToken: string; user: { id: string; email: string } },
        { accessToken: string; user: { id: string; email: string } },
      ];

      // Lower powerUser monthlyTokenLimit to 5000 so 1 call puts them at 100% (over_limit & near_quota!)
      await worker.fetch(
        jsonReq(
          `https://api.keyleaf.dev/v1/admin/users/${powerUser.user.id}`,
          'PATCH',
          { quotas: { monthlyTokenLimit: 5000 } },
          { Authorization: `Bearer ${admin.accessToken}` },
        ),
        env,
        ctx,
      );

      // Push sync ops + upload audio for powerUser
      const syncRes = await worker.fetch(
        jsonReq(
          'https://api.keyleaf.dev/v1/sync/ops',
          'POST',
          {
            ops: [
              {
                clientOpId: 'op-c-1',
                lectureId: '',
                entityId: 'course-1',
                opKind: 'upsert_course',
                actor: 'user',
                payload: { title: 'Algorithms' },
              },
              {
                clientOpId: 'op-l-1',
                lectureId: 'lec-u-1',
                entityId: 'lec-u-1',
                opKind: 'upsert_lecture',
                actor: 'user',
                payload: { courseId: 'course-1', title: 'Graphs 101' },
              },
            ],
          },
          { Authorization: `Bearer ${powerUser.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(syncRes.status).toBe(200);

      const audioRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/audio/lec-u-1', {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${powerUser.accessToken}`,
            'Content-Type': 'audio/ogg',
          },
          body: buildValidOggOpus(120) as BodyInit,
        }),
        env,
        ctx,
      );
      expect(audioRes.status).toBe(201);

      // powerUser executes 1 ask (prompt_hit -> populates cache) + hits 429 quota on second call (logged in server_error_logs)
      const askBody = {
        lectureId: 'lec-u-1',
        question: 'Explain BFS',
        existingBlocks: [],
      };
      const p1 = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askBody, {
          Authorization: `Bearer ${powerUser.accessToken}`,
        }),
        env,
        ctx,
      );
      expect(p1.status).toBe(200);
      await flushBg();

      // Second call triggers 429 QUOTA_EXCEEDED
      const pQuota = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askBody, {
          Authorization: `Bearer ${powerUser.accessToken}`,
        }),
        env,
        ctx,
      );
      expect(pQuota.status).toBe(429);
      await flushBg();

      // Raise quota & hit server cache once so powerUser has BOTH prompt_hit & server_hit!
      await worker.fetch(
        jsonReq(
          `https://api.keyleaf.dev/v1/admin/users/${powerUser.user.id}`,
          'PATCH',
          { quotas: { monthlyTokenLimit: 6000 } },
          { Authorization: `Bearer ${admin.accessToken}` },
        ),
        env,
        ctx,
      );
      const pHit = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/synthesis/ask', 'POST', askBody, {
          Authorization: `Bearer ${powerUser.accessToken}`,
        }),
        env,
        ctx,
      );
      expect(pHit.status).toBe(200);
      expect(pHit.headers.get('x-keyleaf-cache')).toBe('HIT');
      await flushBg();

      // quietUser executes 1 polish so we have 2 users with cached entries
      const q1 = await worker.fetch(
        jsonReq(
          'https://api.keyleaf.dev/v1/synthesis/polish',
          'POST',
          {
            lectureId: 'lec-q-1',
            fullTranscript: 'Short lecture summary transcript.',
            existingBlocks: [],
          },
          { Authorization: `Bearer ${quietUser.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(q1.status).toBe(200);
      await flushBg();

      // Non-admin blocked from new usage & cache routes
      const nonAdminUsage = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/admin/usage/summary', 'GET', undefined, {
          Authorization: `Bearer ${quietUser.accessToken}`,
        }),
        env,
        ctx,
      );
      expect(nonAdminUsage.status).toBe(403);

      // 1. GET /v1/admin/usage/summary
      const summaryRes = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/admin/usage/summary?range=30d', 'GET', undefined, {
          Authorization: `Bearer ${admin.accessToken}`,
        }),
        env,
        ctx,
      );
      expect(summaryRes.status).toBe(200);
      const summary = (await summaryRes.json()) as AdminUsageSummaryResponse;
      expect(summary.range).toBe('30d');
      expect(summary.totals.aiRequests).toBe(3); // power prompt_hit + power server_hit + quiet prompt_hit
      expect(summary.totals.inputTokens).toBe(8000);
      expect(summary.totals.outputTokens).toBe(1200);
      expect(summary.totals.cachedInputTokens).toBe(4000);
      expect(summary.totals.thoughtTokens).toBe(800);
      expect(summary.totals.totalTokens).toBe(10000);
      expect(summary.totals.tokensSaved).toBe(9000); // 2000 + 5000 (server_hit) + 2000
      expect(summary.totals.cacheHits).toEqual({
        promptHits: 2,
        serverHits: 1,
        misses: 0,
        hitRatePct: 100,
      });
      expect(summary.totals.grossCostUsd).toBeGreaterThan(summary.totals.netCostUsd);
      expect(summary.totals.costSavedUsd).toBeGreaterThan(0);
      expect(summary.totals.savingsPct).toBeGreaterThan(0);
      expect(summary.totals.syncOps).toBe(2);
      expect(summary.totals.audioUploadBytes).toBeGreaterThan(0);
      expect(summary.totals.r2StorageBytes).toBeGreaterThan(0);
      expect(summary.totals.rateLimitedCount).toBe(1);
      expect(summary.series.byAction.map((a) => a.action)).toEqual([
        'chunk_synthesis',
        'ask',
        'polish',
        'rebuild',
        'visual_grounding',
      ]);
      expect(summary.series.byAction.find((a) => a.action === 'ask')?.requests).toBe(2);
      expect(summary.series.byAction.find((a) => a.action === 'polish')?.requests).toBe(1);
      expect(summary.cache.enabled).toBe(true);
      expect(summary.cache.activeEntries).toBe(2);
      expect(summary.cache.totalHits).toBe(1);
      expect(summary.cache.totalBytes).toBeGreaterThan(0);
      expect(summary.cache.totalTokensSaved).toBe(5000);
      expect(summary.cache.runtime.systemConfigCache.ttlSec).toBe(10);
      expect(summary.cache.runtime.systemConfigCache.hits + summary.cache.runtime.systemConfigCache.misses).toBeGreaterThan(0);
      expect(summary.cache.runtime.jwksCache.ttlSec).toBe(300);

      // 2. GET /v1/admin/usage/users (filter near_quota + sort + CSV export)
      const nearQuotaRes = await worker.fetch(
        jsonReq(
          'https://api.keyleaf.dev/v1/admin/usage/users?range=30d&quotaStatus=near_quota&sort=quotaPct&order=desc',
          'GET',
          undefined,
          { Authorization: `Bearer ${admin.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(nearQuotaRes.status).toBe(200);
      const nearQuotaBody = (await nearQuotaRes.json()) as AdminUsageUsersResponse;
      expect(nearQuotaBody.items).toHaveLength(1);
      expect(nearQuotaBody.items[0]!.userId).toBe(powerUser.user.id);
      expect(nearQuotaBody.items[0]!.monthlyUsage.quotaPct).toBeGreaterThanOrEqual(80);
      expect(nearQuotaBody.items[0]!.period.serverHits).toBe(1);
      expect(nearQuotaBody.items[0]!.period.promptHits).toBe(1);
      expect(nearQuotaBody.items[0]!.period.syncOps).toBe(2);
      expect(nearQuotaBody.items[0]!.period.rateLimitedCount).toBe(1);
      expect(nearQuotaBody.items[0]!.cacheFootprint.activeEntries).toBe(1);
      expect(nearQuotaBody.items[0]!.cacheFootprint.totalHits).toBe(1);

      const csvRes = await worker.fetch(
        jsonReq(
          'https://api.keyleaf.dev/v1/admin/usage/users?range=30d&format=csv&sort=cachedTokens&order=desc',
          'GET',
          undefined,
          { Authorization: `Bearer ${admin.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers.get('content-type')).toContain('text/csv');
      expect(csvRes.headers.get('content-disposition')).toContain('keyleaf-usage-users-30d.csv');
      const csvText = await csvRes.text();
      expect(csvText).toContain('user_id,email,display_name');
      // OWASP CSV Formula Injection neutralized with leading single quote!
      expect(csvText).toContain("'=CMD|'/C calc'!A0");
      expect(csvText).not.toContain(",=CMD|");

      // 3. GET /v1/admin/usage/users/:id
      const detailRes = await worker.fetch(
        jsonReq(
          `https://api.keyleaf.dev/v1/admin/usage/users/${powerUser.user.id}?range=7d`,
          'GET',
          undefined,
          { Authorization: `Bearer ${admin.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as AdminUsageUserDetailResponse;
      expect(detail.user.id).toBe(powerUser.user.id);
      expect(detail.user.usage.monthlyCachedTokensUsed).toBe(7000);
      expect(detail.period.totalTokens).toBe(5000);
      expect(detail.period.tokensSaved).toBe(7000);
      expect(detail.timeline).toHaveLength(7);
      expect(detail.byModel).toHaveLength(1);
      expect(detail.recentLectures).toHaveLength(1);
      expect(detail.cacheFootprint.activeEntries).toBe(1);

      const badDetailRes = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/admin/usage/users/not-a-uuid', 'GET', undefined, {
          Authorization: `Bearer ${admin.accessToken}`,
        }),
        env,
        ctx,
      );
      expect(badDetailRes.status).toBe(400);

      // 4. POST /v1/admin/cache/purge (user -> expired -> all) + audit verification
      const purgeUserRes = await worker.fetch(
        jsonReq(
          'https://api.keyleaf.dev/v1/admin/cache/purge',
          'POST',
          { scope: 'user', userId: powerUser.user.id },
          { Authorization: `Bearer ${admin.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(purgeUserRes.status).toBe(200);
      const purgeUser = (await purgeUserRes.json()) as AdminCachePurgeResult;
      expect(purgeUser.scope).toBe('user');
      expect(purgeUser.userId).toBe(powerUser.user.id);
      expect(purgeUser.deletedEntries).toBe(1);
      expect(purgeUser.freedBytes).toBeGreaterThan(0);

      // Expire quietUser's remaining entry and purge expired
      now += 4000 * 1000;
      const freshAdmin = (await (
        await worker.fetch(
          jsonReq('https://api.keyleaf.dev/v1/auth/login', 'POST', {
            email: 'usage-admin@keyleaf.dev',
            password: 'UsageAdmin!2026',
          }),
          env,
          ctx,
        )
      ).json()) as { accessToken: string };

      const purgeExpiredRes = await worker.fetch(
        jsonReq(
          'https://api.keyleaf.dev/v1/admin/cache/purge',
          'POST',
          { scope: 'expired' },
          { Authorization: `Bearer ${freshAdmin.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(purgeExpiredRes.status).toBe(200);
      const purgeExpired = (await purgeExpiredRes.json()) as AdminCachePurgeResult;
      expect(purgeExpired.deletedEntries).toBe(1);

      const purgeAllRes = await worker.fetch(
        jsonReq(
          'https://api.keyleaf.dev/v1/admin/cache/purge',
          'POST',
          { scope: 'all' },
          { Authorization: `Bearer ${freshAdmin.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(purgeAllRes.status).toBe(200);
      expect(((await purgeAllRes.json()) as AdminCachePurgeResult).deletedEntries).toBe(0);

      // Reset tokens quota resets monthlyCachedTokensUsed too
      const resetRes = await worker.fetch(
        jsonReq(
          `https://api.keyleaf.dev/v1/admin/users/${powerUser.user.id}/reset-quota`,
          'POST',
          { scope: 'tokens', reason: 'Monthly adjustment' },
          { Authorization: `Bearer ${freshAdmin.accessToken}` },
        ),
        env,
        ctx,
      );
      expect(resetRes.status).toBe(200);
      const resetBody = (await resetRes.json()) as {
        user: { usage: { monthlyTokensUsed: number; monthlyCachedTokensUsed: number } };
      };
      expect(resetBody.user.usage.monthlyTokensUsed).toBe(0);
      expect(resetBody.user.usage.monthlyCachedTokensUsed).toBe(0);

      // Verify cache.purge actions were recorded in audit log
      const auditRes = await worker.fetch(
        jsonReq('https://api.keyleaf.dev/v1/admin/audit-logs?action=cache.purge', 'GET', undefined, {
          Authorization: `Bearer ${freshAdmin.accessToken}`,
        }),
        env,
        ctx,
      );
      const auditBody = (await auditRes.json()) as { items: Array<{ action: string }> };
      expect(auditBody.items).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  test('non-CORS PATCH /v1/admin/system/config preserves env.ALLOWED_ORIGINS, allows same-origin mutations, and blocks foreign origins', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwk = await generateTestEs256PrivateJwkJson('cors-lockout-reg-1');
    const pendingBg: Promise<unknown>[] = [];
    const ctx: ExecutionContextLike = { waitUntil: (p) => pendingBg.push(p) };
    const worker = createCloudBackboneWorker({
      clock: () => BASE_NOW,
      logSink: () => undefined,
    });

    const workerOrigin = 'https://keyleaf-cloud-backbone-live.chouwzi.workers.dev';
    const configuredAppOrigin = 'https://custom-admin.keyleaf.dev';
    const env: WorkerEnv = {
      DB: db,
      R2_AUDIO: new InMemoryR2Bucket(),
      ENVIRONMENT: 'test',
      AUTH_JWT_PRIVATE_JWK: privateJwk,
      ADMIN_BOOTSTRAP_EMAIL: 'usage-admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'UsageAdmin!2026',
      ALLOWED_ORIGINS: `${workerOrigin},${configuredAppOrigin}`,
    };

    try {
      // Confirm initial D1 row starts with updated_by = NULL and stale SQL default cors_allowed_origins_json
      const preRow = await db
        .prepare(`SELECT cors_allowed_origins_json, updated_by FROM system_config WHERE id = 1`)
        .first<Record<string, unknown>>();
      expect(preRow?.['updated_by']).toBeNull();
      expect(preRow?.['cors_allowed_origins_json']).toBe('["https://app.keyleaf.dev"]');

      const loginRes = await worker.fetch(
        jsonReq(`${workerOrigin}/v1/auth/login`, 'POST', {
          email: 'usage-admin@keyleaf.dev',
          password: 'UsageAdmin!2026',
        }, { Origin: workerOrigin }),
        env,
        ctx,
      );
      expect(loginRes.status).toBe(200);
      const { accessToken } = (await loginRes.json()) as { accessToken: string };

      // 1. Save ONLY features.responseCacheTtlSec (non-CORS patch) from unified same-origin /admin/
      const patchRes = await worker.fetch(
        jsonReq(
          `${workerOrigin}/v1/admin/system/config`,
          'PATCH',
          { features: { responseCacheTtlSec: 1800 } },
          { Authorization: `Bearer ${accessToken}`, Origin: workerOrigin },
        ),
        env,
        ctx,
      );
      expect(patchRes.status).toBe(200);
      const patchBody = (await patchRes.json()) as {
        config: { corsAllowedOrigins: string[]; features: { responseCacheTtlSec: number } };
      };
      expect(patchBody.config.features.responseCacheTtlSec).toBe(1800);
      expect(patchBody.config.corsAllowedOrigins).toEqual([workerOrigin, configuredAppOrigin]);

      // 2. Subsequent same-origin POST /v1/admin/cache/purge MUST succeed (200, zero self-lockout!)
      const purgeSameOrigin = await worker.fetch(
        jsonReq(
          `${workerOrigin}/v1/admin/cache/purge`,
          'POST',
          { scope: 'all' },
          { Authorization: `Bearer ${accessToken}`, Origin: workerOrigin },
        ),
        env,
        ctx,
      );
      expect(purgeSameOrigin.status).toBe(200);

      // 3. Previously configured env.ALLOWED_ORIGINS cross-origin client MUST still succeed (200)
      const allowedCrossOrigin = await worker.fetch(
        jsonReq(
          `${workerOrigin}/v1/admin/usage/summary?range=7d`,
          'GET',
          undefined,
          { Authorization: `Bearer ${accessToken}`, Origin: configuredAppOrigin },
        ),
        env,
        ctx,
      );
      expect(allowedCrossOrigin.status).toBe(200);

      // 4. Even if admin removes workerOrigin from corsAllowedOrigins, same-origin still works without self-lockout
      const narrowCorsRes = await worker.fetch(
        jsonReq(
          `${workerOrigin}/v1/admin/system/config`,
          'PATCH',
          { corsAllowedOrigins: [configuredAppOrigin] },
          { Authorization: `Bearer ${accessToken}`, Origin: workerOrigin },
        ),
        env,
        ctx,
      );
      expect(narrowCorsRes.status).toBe(200);

      const stillSameOrigin = await worker.fetch(
        jsonReq(
          `${workerOrigin}/v1/admin/cache/purge`,
          'POST',
          { scope: 'expired' },
          { Authorization: `Bearer ${accessToken}`, Origin: workerOrigin },
        ),
        env,
        ctx,
      );
      expect(stillSameOrigin.status).toBe(200);

      // 5. Foreign origin MUST still be blocked with 403 ORIGIN_NOT_ALLOWED!
      const evilOrigin = await worker.fetch(
        jsonReq(
          `${workerOrigin}/v1/admin/cache/purge`,
          'POST',
          { scope: 'all' },
          { Authorization: `Bearer ${accessToken}`, Origin: 'https://evil.example' },
        ),
        env,
        ctx,
      );
      expect(evilOrigin.status).toBe(403);
      expect(((await evilOrigin.json()) as { error: { code: string } }).error.code).toBe(
        'ORIGIN_NOT_ALLOWED',
      );
    } finally {
      db.close();
    }
  });

  test('SEC-08: synthesis cache key differentiates existingBlocks audioStartMs/audioEndMs and invalidates legacy v1 entries', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwk = await generateTestEs256PrivateJwkJson('cache-sec08-1');
    let upstreamCalls = 0;
    const pendingBg: Promise<unknown>[] = [];
    const ctx: ExecutionContextLike = { waitUntil: (p) => pendingBg.push(p) };
    const flushBg = async () => {
      await Promise.all(pendingBg.splice(0));
    };
    const sha256Hex = async (value: string): Promise<string> => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    };

    const worker = createCloudBackboneWorker({
      clock: () => BASE_NOW,
      logSink: () => undefined,
      fetchFn: (async () => {
        upstreamCalls += 1;
        return buildGeminiTextResponse(
          { verbatimTranscript: '', answerMd: `Fresh Polish #${upstreamCalls}`, citations: [], mutations: [] },
          { promptTokenCount: 500, candidatesTokenCount: 100, totalTokenCount: 600 },
        );
      }) as typeof fetch,
    });
    const env = buildTestWorkerEnv(db, privateJwk);

    try {
      const { users } = await setupAdminAndUsers({
        worker,
        env,
        ctx,
        users: [{ email: 'ts-user@keyleaf.dev', password: 'TsUser!2026', displayName: 'TS User' }],
      });
      const user = users[0]!;
      const modelId = DEFAULT_DEEP_MODEL_ID;
      const baseBlock = {
        id: 'blk-ts-1',
        sortKey: '0001V',
        type: 'paragraph',
        status: 'draft',
        contentMd: 'Dynamic programming memoizes overlapping subproblems.',
      };

      // Seed a legacy v:1 cache row (pre-PR #136, without audioStartMs/audioEndMs)
      const legacyV1Key = await sha256Hex(
        JSON.stringify({
          v: 1,
          userId: user.user.id.toLowerCase(),
          action: 'polish',
          provider: 'gemini',
          model: modelId,
          lectureId: 'lec-ts-cache',
          question: null,
          transcriptHint: null,
          fullTranscript: null,
          courseGlossary: null,
          preferences: null,
          existingBlocks: [
            [baseBlock.id, baseBlock.sortKey, baseBlock.type, baseBlock.status, baseBlock.contentMd, null, null, null],
          ],
        }),
      );
      const staleV1Json = JSON.stringify({
        action: 'polish',
        lectureId: 'lec-ts-cache',
        provider: 'gemini',
        model: modelId,
        audioDeliveryMode: 'none',
        verbatimTranscript: '',
        answerMd: 'STALE_V1_ENTRY',
        citations: [],
        mutations: [],
        skippedLockedBlockIds: [],
      });
      await db
        .prepare(
          `INSERT INTO synthesis_cache (
            user_id, cache_key, lecture_id, action, provider, model_id, response_json,
            size_bytes, input_tokens, output_tokens, thought_tokens, estimated_cost_usd,
            hit_count, last_hit_at, expires_at, created_at
          ) VALUES (?, ?, 'lec-ts-cache', 'polish', 'gemini', ?, ?, ?, 500, 100, 0, 0, 0, NULL, ?, ?)`,
        )
        .bind(user.user.id.toLowerCase(), legacyV1Key, modelId, staleV1Json, staleV1Json.length, BASE_NOW + 3_600_000, BASE_NOW)
        .run();

      const postPolish = async (timestamps: { audioStartMs?: number; audioEndMs?: number }) => {
        const res = await worker.fetch(
          jsonReq(
            'https://api.keyleaf.dev/v1/synthesis/polish',
            'POST',
            {
              lectureId: 'lec-ts-cache',
              model: modelId,
              existingBlocks: [{ ...baseBlock, ...timestamps }],
            },
            { Authorization: `Bearer ${user.accessToken}` },
          ),
          env,
          ctx,
        );
        await flushBg();
        expect(res.status).toBe(200);
        return {
          cacheHeader: res.headers.get('x-keyleaf-cache'),
          body: (await res.json()) as { answerMd: string },
        };
      };

      // 1. Omitted timestamps MISS against legacy v:1 row (v:1 -> v:2 invalidation)
      const first = await postPolish({});
      expect(first.cacheHeader).toBe('MISS');
      expect(first.body.answerMd).toBe('Fresh Polish #1');
      expect(upstreamCalls).toBe(1);

      // 2. Explicit 0/0 matches omitted defaults (HIT)
      const explicitZero = await postPolish({ audioStartMs: 0, audioEndMs: 0 });
      expect(explicitZero.cacheHeader).toBe('HIT');
      expect(explicitZero.body.answerMd).toBe('Fresh Polish #1');
      expect(upstreamCalls).toBe(1);

      // 3. Changing audioStartMs produces a distinct cache key (MISS)
      const changedStart = await postPolish({ audioStartMs: 42_000, audioEndMs: 0 });
      expect(changedStart.cacheHeader).toBe('MISS');
      expect(changedStart.body.answerMd).toBe('Fresh Polish #2');
      expect(upstreamCalls).toBe(2);

      // 4. Changing audioEndMs produces another distinct cache key (MISS), then repeats as HIT
      const changedEnd = await postPolish({ audioStartMs: 42_000, audioEndMs: 68_500 });
      expect(changedEnd.cacheHeader).toBe('MISS');
      expect(changedEnd.body.answerMd).toBe('Fresh Polish #3');
      expect(upstreamCalls).toBe(3);

      const repeatChangedEnd = await postPolish({ audioStartMs: 42_000, audioEndMs: 68_500 });
      expect(repeatChangedEnd.cacheHeader).toBe('HIT');
      expect(repeatChangedEnd.body.answerMd).toBe('Fresh Polish #3');
      expect(upstreamCalls).toBe(3);

      const distinctRow = await db
        .prepare(`SELECT COUNT(DISTINCT cache_key) AS cnt FROM synthesis_cache WHERE user_id = ?`)
        .bind(user.user.id.toLowerCase())
        .first<{ cnt: number }>();
      expect(Number(distinctRow?.cnt ?? 0)).toBe(4);
    } finally {
      db.close();
    }
  });
});
