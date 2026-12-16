import { describe, expect, test } from 'bun:test';
import {
  createJwksFetcher,
  decodeBase64UrlToBytes,
  generateEs256KeyPair,
  hashPasswordPbkdf2,
  importEs256SigningKey,
  signEs256Jwt,
  verifyPasswordPbkdf2,
  verifySupabaseJwt,
} from '../src/auth';
import { handleAdminRequest } from '../src/adminRoutes';
import { D1AdminStore, D1SyncStorageBackend } from '../src/d1Storage';
import { createCloudBackboneWorker } from '../src/index';
import { NoteSynthesisModule } from '../src/noteSynthesis';
import { OpLogSyncEngine } from '../src/opLogSync';
import {
  CloudApiError,
  isValidEmail,
  readBoundedResponseBytes,
  readStreamBytesLimited,
  StreamBodyExceededError,
  stripTrailingSlashes,
  validateCorsOriginEntry,
  type D1DatabaseLike,
  type WorkerEnv,
} from '../src/types';
import {
  buildValidOggOpus,
  generateTestEs256PrivateJwkJson,
  SqliteD1TestDatabase,
} from './d1Harness';
import { InMemoryR2Bucket } from './inMemoryR2';
import { InMemoryAdminStore, InMemorySyncStorageBackend } from './inMemoryStores';

const FIXED_NOW = 1_796_000_000_000;

describe('Worker-Native ES256 Auth, PBKDF2-SHA256, Admin RBAC & Full D1 Admin CRUD', () => {
  test('PBKDF2-SHA256 hashes passwords with random salt and verifies in constant time', async () => {
    const h1 = await hashPasswordPbkdf2('CorrectHorseBattery99!', 10_000);
    const h2 = await hashPasswordPbkdf2('CorrectHorseBattery99!', 10_000);
    expect(h1.startsWith('pbkdf2_sha256$10000$')).toBe(true);
    expect(h1).not.toBe(h2); // Unique salt per hash
    expect(await verifyPasswordPbkdf2('CorrectHorseBattery99!', h1)).toBe(true);
    expect(await verifyPasswordPbkdf2('WrongPassword!', h1)).toBe(false);
    expect(await verifyPasswordPbkdf2('CorrectHorseBattery99!', null)).toBe(false);
  });

  test('auth lifecycle: ES256-only JWTs, refresh flow, anti-squatting bootstrap admin, JWKS endpoint & RBAC enforcement', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const bucket = new InMemoryR2Bucket();
    let now = FIXED_NOW;
    const worker = createCloudBackboneWorker({
      clock: () => now,
      logSink: () => {},
    });

    const env: WorkerEnv = {
      DB: db,
      R2_AUDIO: bucket,
      ENVIRONMENT: 'test',
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'boss@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'BootstrapAdminPassword!2026',
      ALLOWED_ORIGINS: 'https://admin.keyleaf.dev,https://app.keyleaf.dev',
      GEMINI_API_KEY: 'test-gemini-placeholder-9876',
    };

    try {
      // 1. Public JWKS exposes ES256 P-256 public key ONLY (zero private 'd' field!)
      const jwksRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/.well-known/jwks.json'),
        env,
      );
      expect(jwksRes.status).toBe(200);
      const jwksBody = (await jwksRes.json()) as { keys: Array<Record<string, unknown>> };
      expect(jwksBody.keys).toHaveLength(1);
      expect(jwksBody.keys[0]?.['kty']).toBe('EC');
      expect(jwksBody.keys[0]?.['crv']).toBe('P-256');
      expect(jwksBody.keys[0]?.['alg']).toBe('ES256');
      expect(jwksBody.keys[0]?.['d']).toBeUndefined();

      // 2. Security check: attacker CANNOT register with reserved ADMIN_BOOTSTRAP_EMAIL!
      const squatRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'boss@keyleaf.dev',
            password: 'AttackerPassword123!',
          }),
        }),
        env,
      );
      expect(squatRes.status).toBe(403);

      // 3. Regular user registration -> ES256 JWT + refresh token
      const regRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'student@keyleaf.dev',
            password: 'StudentPassword!2026',
            displayName: 'Student One',
          }),
        }),
        env,
      );
      expect(regRes.status).toBe(201);
      const regBody = (await regRes.json()) as {
        accessToken: string;
        refreshToken: string;
        user: { id: string; role: string; email: string };
      };
      expect(regBody.user.role).toBe('user');

      // Inspect JWT header strictly: MUST be ES256 (never HS*)
      const headerJson = JSON.parse(
        new TextDecoder().decode(decodeBase64UrlToBytes(regBody.accessToken.split('.')[0]!)),
      ) as { alg: string };
      expect(headerJson.alg).toBe('ES256');

      // Refresh token MUST NOT be accepted on access-token routes!
      const refreshAsAccess = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/me', {
          headers: { Authorization: `Bearer ${regBody.refreshToken}` },
        }),
        env,
      );
      expect(refreshAsAccess.status).toBe(401);

      // Access token MUST NOT be accepted on /v1/auth/refresh!
      const accessAsRefresh = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: regBody.accessToken }),
        }),
        env,
      );
      expect(accessAsRefresh.status).toBe(401);

      // Valid refresh issues new ES256 session
      const refreshRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: regBody.refreshToken }),
        }),
        env,
      );
      expect(refreshRes.status).toBe(200);

      // GET /v1/auth/me returns user profile
      const meRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/me', {
          headers: { Authorization: `Bearer ${regBody.accessToken}` },
        }),
        env,
      );
      expect(meRes.status).toBe(200);
      const meBody = (await meRes.json()) as { email: string; role: string };
      expect(meBody.email).toBe('student@keyleaf.dev');
      expect(meBody.role).toBe('user');

      // 4. Admin RBAC enforcement on /v1/admin/*
      const unauthAdmin = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/overview'),
        env,
      );
      expect(unauthAdmin.status).toBe(401);

      const userOnAdmin = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/overview', {
          headers: { Authorization: `Bearer ${regBody.accessToken}` },
        }),
        env,
      );
      expect(userOnAdmin.status).toBe(403);
      const forbidBody = (await userOnAdmin.json()) as { error: { code: string } };
      expect(forbidBody.error.code).toBe('ADMIN_FORBIDDEN');

      // 5. Admin bootstrap login with wrong password -> 401; correct password -> 200 admin ES256 JWT
      const badBootLogin = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'boss@keyleaf.dev',
            password: 'WrongPassword!',
          }),
        }),
        env,
      );
      expect(badBootLogin.status).toBe(401);

      const adminLoginRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'boss@keyleaf.dev',
            password: 'BootstrapAdminPassword!2026',
          }),
        }),
        env,
      );
      expect(adminLoginRes.status).toBe(200);
      const adminSession = (await adminLoginRes.json()) as {
        accessToken: string;
        user: { id: string; role: string; email: string };
      };
      expect(adminSession.user.role).toBe('admin');

      const adminMeRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/me', {
          headers: { Authorization: `Bearer ${adminSession.accessToken}` },
        }),
        env,
      );
      expect(adminMeRes.status).toBe(200);
      const adminMeBody = (await adminMeRes.json()) as {
        userId: string;
        email: string;
        role: string;
        environment: string;
      };
      expect(adminMeBody.userId).toBe(adminSession.user.id);
      expect(adminMeBody.role).toBe('admin');
      expect(adminMeBody.environment).toBe('test');
    } finally {
      db.close();
    }
  });

  test('full /v1/admin/* CRUD, overview charts, D1 sync/rebalance, orphan audio cleanup, config validation, and 5W audit logs', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    let now = FIXED_NOW;
    const bucket = new InMemoryR2Bucket(() => now);
    const privateJwkJson = await generateTestEs256PrivateJwkJson('staging-kid');
    const worker = createCloudBackboneWorker({
      clock: () => {
        now += 1000;
        return now;
      },
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
      logSink: () => {},
    });

    const env: WorkerEnv = {
      DB: db,
      R2_AUDIO: bucket,
      ENVIRONMENT: 'staging',
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'AdminStrongPassword!2026',
      ALLOWED_ORIGINS: 'https://admin.keyleaf.dev',
      GEMINI_API_KEY: 'test-gemini-placeholder-secret-7788',
      ASSETS: {
        async fetch(req: Request) {
          return new Response(`STATIC_ASSET:${new URL(req.url).pathname}`, { status: 200 });
        },
      },
    };

    try {
      // Static assets passthrough works for non-/v1/* paths and attaches strict SPA security headers (MEDIUM-03).
      const assetRes = await worker.fetch(new Request('https://admin.keyleaf.dev/models'), env);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('x-frame-options')).toBe('DENY');
      expect(assetRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(assetRes.headers.get('referrer-policy')).toBe('no-referrer');
      expect(assetRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(assetRes.headers.get('strict-transport-security')).toContain('max-age=');
      expect(await assetRes.text()).toBe('STATIC_ASSET:/models');

      // CORS preflight allows PATCH & DELETE for Admin CRUD and NEVER exposes X-Admin-Bootstrap-Secret (HIGH-04).
      const preflight = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models/gemini-2.5-flash', {
          method: 'OPTIONS',
          headers: { Origin: 'https://admin.keyleaf.dev' },
        }),
        env,
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-methods')).toContain('PATCH');
      expect(preflight.headers.get('access-control-allow-methods')).toContain('DELETE');
      expect(preflight.headers.get('access-control-allow-headers')).not.toContain('X-Admin-Bootstrap-Secret');

      // Login admin + register student
      const adminLogin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: 'admin@keyleaf.dev',
              password: 'AdminStrongPassword!2026',
            }),
          }),
          env,
        )
      ).json()) as { accessToken: string; user: { id: string } };
      const adminToken = adminLogin.accessToken;
      const adminUserId = adminLogin.user.id;

      const studentReg = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: 'alice@keyleaf.dev',
              password: 'AlicePassword!2026',
              displayName: 'Alice',
            }),
          }),
          env,
        )
      ).json()) as { accessToken: string; user: { id: string } };
      const studentToken = studentReg.accessToken;
      const studentId = studentReg.user.id;

      // -----------------------------------------------------------------------
      // A. Models CRUD + Active-Default Protection + Test Probe
      // -----------------------------------------------------------------------
      const listModelsRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(listModelsRes.status).toBe(200);
      const listModelsBody = (await listModelsRes.json()) as {
        items: Array<{ id: string; isDefaultFast: boolean; isDefaultDeep: boolean; enabled: boolean }>;
        defaultFastModelId: string;
        defaultDeepModelId: string;
        total: number;
      };
      expect(listModelsBody.defaultFastModelId).toBe('gemini-flash-lite-latest');
      expect(listModelsBody.defaultDeepModelId).toBe('gemini-flash-lite-latest');
      expect(listModelsBody.total).toBeGreaterThanOrEqual(5);

      // Cannot disable or delete active default model -> 409 MODEL_IN_USE
      const disableDefaultRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models/gemini-flash-lite-latest', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ enabled: false }),
        }),
        env,
      );
      expect(disableDefaultRes.status).toBe(409);
      expect(((await disableDefaultRes.json()) as { error: { code: string } }).error.code).toBe(
        'MODEL_IN_USE',
      );

      const deleteDefaultRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models/gemini-flash-lite-latest', {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(deleteDefaultRes.status).toBe(409);

      // Create custom model -> 201, duplicate -> 409 MODEL_DUPLICATE
      const createModelPayload = {
        id: 'gemini-custom-fast',
        displayName: 'Gemini Custom Fast',
        provider: 'gemini',
        tier: 'fast',
        enabled: true,
        supportsAudio: true,
        supportsNativeOgg: true,
        supportsStreaming: true,
        priority: 15,
        inputCostPer1mUsd: 0.1,
        outputCostPer1mUsd: 0.4,
        description: 'Custom fast lecture model',
      };
      const createModelRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(createModelPayload),
        }),
        env,
      );
      expect(createModelRes.status).toBe(201);

      const dupModelRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(createModelPayload),
        }),
        env,
      );
      expect(dupModelRes.status).toBe(409);
      expect(((await dupModelRes.json()) as { error: { code: string } }).error.code).toBe(
        'MODEL_DUPLICATE',
      );

      // Set default deep to custom model, test it, then reassign back & delete custom model
      const setDefRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models/gemini-custom-fast/set-default', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ slot: 'deep' }),
        }),
        env,
      );
      expect(setDefRes.status).toBe(200);
      expect(((await setDefRes.json()) as { defaultDeepModelId: string }).defaultDeepModelId).toBe(
        'gemini-custom-fast',
      );

      const testModelRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models/gemini-custom-fast/test', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(testModelRes.status).toBe(200);
      const testModelBody = (await testModelRes.json()) as {
        ok: boolean;
        sampleTokens?: { totalTokens: number };
      };
      expect(testModelBody.ok).toBe(true);
      expect(testModelBody.sampleTokens?.totalTokens).toBe(20);

      // Reassign deep back to gemini-flash-lite-latest, then delete gemini-custom-fast
      await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models/gemini-flash-lite-latest/set-default', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ slot: 'both' }),
        }),
        env,
      );
      const delCustomRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/models/gemini-custom-fast', {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(delCustomRes.status).toBe(200);

      // -----------------------------------------------------------------------
      // B. Users CRUD + Self-Action Protection + Quota Reset
      // -----------------------------------------------------------------------
      const selfSuspendRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${adminUserId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ status: 'suspended' }),
        }),
        env,
      );
      expect(selfSuspendRes.status).toBe(400);
      expect(((await selfSuspendRes.json()) as { error: { code: string } }).error.code).toBe(
        'SELF_ACTION_BLOCKED',
      );

      const selfDemoteRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${adminUserId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ role: 'user' }),
        }),
        env,
      );
      expect(selfDemoteRes.status).toBe(400);

      const selfDeleteRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${adminUserId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(selfDeleteRes.status).toBe(400);

      // Provision a new user via admin POST, inspect detail, patch quotas, reset quota, delete
      const createUserRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/users', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email: 'bob@keyleaf.dev',
            displayName: 'Bob',
            role: 'user',
            quotas: { monthlyRequestLimit: 500 },
          }),
        }),
        env,
      );
      expect(createUserRes.status).toBe(201);
      const bobId = ((await createUserRes.json()) as { user: { id: string } }).user.id;

      const userDetailRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${bobId}`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(userDetailRes.status).toBe(200);
      const userDetailBody = (await userDetailRes.json()) as {
        user: { email: string; quotas: { monthlyRequestLimit: number } };
        dailyUsage30d: unknown[];
      };
      expect(userDetailBody.user.quotas.monthlyRequestLimit).toBe(500);
      expect(userDetailBody.dailyUsage30d).toHaveLength(30);

      const resetQuotaRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${bobId}/reset-quota`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ scope: 'all', reason: 'Support grant' }),
        }),
        env,
      );
      expect(resetQuotaRes.status).toBe(200);

      const deleteBobRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${bobId}?purgeAudio=true`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(deleteBobRes.status).toBe(200);

      // -----------------------------------------------------------------------
      // C. D1 Sync (Courses + Lectures + Deep Block Keys + Audio) & Admin Content CRUD
      // -----------------------------------------------------------------------
      const syncPushRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/sync/ops', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${studentToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            ops: [
              {
                clientOpId: 'op-course-1',
                lectureId: '',
                entityId: 'cs-101',
                opKind: 'upsert_course',
                actor: 'user',
                payload: { title: 'Algorithms 101', colorHex: '#2563EB' },
              },
              {
                clientOpId: 'op-lec-1',
                lectureId: 'lec-dp-1',
                entityId: 'lec-dp-1',
                opKind: 'upsert_lecture',
                actor: 'user',
                payload: { courseId: 'cs-101', title: 'Dynamic Programming', status: 'COMPLETED', durationMs: 180000 },
              },
              {
                clientOpId: 'op-blk-deep',
                lectureId: 'lec-dp-1',
                entityId: 'blk-1',
                opKind: 'insert_block',
                actor: 'user',
                payload: { sortKey: `${'0'.repeat(52)}V`, contentMd: 'Bellman equation', status: 'user_locked' },
              },
            ],
          }),
        }),
        env,
      );
      expect(syncPushRes.status).toBe(200);
      const syncPushBody = (await syncPushRes.json()) as {
        results: Array<{ outcome: string }>;
        shouldRebalanceLectureIds: string[];
      };
      expect(syncPushBody.results.every((r) => r.outcome === 'APPLIED')).toBe(true);
      expect(syncPushBody.shouldRebalanceLectureIds).toEqual(['lec-dp-1']);

      // Upload audio for lec-dp-1 + seed an orphan R2 audio object
      const ogg = buildValidOggOpus(80);
      const putAudioRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/audio/lec-dp-1', {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${studentToken}`,
            'Content-Type': 'audio/ogg',
            'X-Keyleaf-Duration-Ms': '180000',
          },
          body: ogg as BodyInit,
        }),
        env,
      );
      expect(putAudioRes.status).toBe(201);

      const orphanKey = `audio/${studentId}/lec-orphaned-99.ogg`;
      await bucket.put(orphanKey, ogg, { httpMetadata: { contentType: 'audio/ogg' } });

      // Admin lists lectures needing rebalance and runs 1-click rebalance
      const lecsNeedsRebal = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/content/lectures?needsRebalance=true', {
            headers: { Authorization: `Bearer ${adminToken}` },
          }),
          env,
        )
      ).json()) as { items: Array<{ id: string; needsRebalance: boolean }> };
      expect(lecsNeedsRebal.items).toHaveLength(1);
      expect(lecsNeedsRebal.items[0]?.id).toBe('lec-dp-1');

      const rebalRes = await worker.fetch(
        new Request(
          `https://api.keyleaf.dev/v1/admin/content/lectures/${studentId}/lec-dp-1/rebalance`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}` },
          },
        ),
        env,
      );
      expect(rebalRes.status).toBe(200);
      const rebalBody = (await rebalRes.json()) as { rebalanceEpoch: number; updatedCount: number };
      expect(rebalBody.rebalanceEpoch).toBe(1);
      expect(rebalBody.updatedCount).toBe(1);

      // Admin audio view detects orphan object; dryRun previews it; dryRun=false removes only orphan
      const audioListBody = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/content/audio', {
            headers: { Authorization: `Bearer ${adminToken}` },
          }),
          env,
        )
      ).json()) as {
        summary: { totalObjects: number; orphanR2Count: number };
      };
      expect(audioListBody.summary.totalObjects).toBe(2);
      expect(audioListBody.summary.orphanR2Count).toBe(1);

      // MEDIUM-06: Fresh orphan inside 10-minute grace window is skipped to prevent racing in-flight uploads.
      const freshDryRunRes = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/content/audio/cleanup-orphans', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ dryRun: true }),
          }),
          env,
        )
      ).json()) as { matchedKeys: string[]; skippedRecentCount: number; deletedCount: number };
      expect(freshDryRunRes.matchedKeys).toEqual([]);
      expect(freshDryRunRes.skippedRecentCount).toBe(1);

      // Advance clock past 10-minute grace window: dryRun previews orphan; dryRun=false removes only orphan.
      now += 11 * 60 * 1000;
      const dryRunRes = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/content/audio/cleanup-orphans', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ dryRun: true }),
          }),
          env,
        )
      ).json()) as { matchedKeys: string[]; deletedCount: number };
      expect(dryRunRes.matchedKeys).toEqual([orphanKey]);
      expect(dryRunRes.deletedCount).toBe(0);

      const execCleanRes = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/content/audio/cleanup-orphans', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ dryRun: false }),
          }),
          env,
        )
      ).json()) as { deletedCount: number; freedBytes: number };
      expect(execCleanRes.deletedCount).toBe(1);
      expect(execCleanRes.freedBytes).toBe(ogg.byteLength);

      // Delete individual audio object via JSON POST body (preserves %2f traversal protection)
      const linkedKey = `audio/${studentId}/lec-dp-1.ogg`;
      const delAudioRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/content/audio/delete', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ r2Key: linkedKey }),
        }),
        env,
      );
      expect(delAudioRes.status).toBe(200);

      // Delete course cascades cleanly
      const delCourseRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/content/courses/${studentId}/cs-101`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(delCourseRes.status).toBe(200);
      expect(((await delCourseRes.json()) as { deletedLectures: number }).deletedLectures).toBe(1);

      // -----------------------------------------------------------------------
      // D. System Config, Secret Masking, Provider Health, Overview Charts & Audit Logs
      // -----------------------------------------------------------------------
      const cfgRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/system/config', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(cfgRes.status).toBe(200);
      const cfgRawText = await cfgRes.text();
      // NEVER expose raw API key secret!
      expect(cfgRawText).not.toContain('test-gemini-placeholder-secret-7788');
      const cfgBody = JSON.parse(cfgRawText) as {
        providers: Array<{ id: string; secretConfigured: boolean; secretHint: string | null }>;
      };
      const geminiProv = cfgBody.providers.find((p) => p.id === 'gemini');
      expect(geminiProv?.secretConfigured).toBe(true);
      expect(geminiProv?.secretHint).toBe('****7788');

      // Wildcard CORS or private upstream host rejected with 400 CONFIG_INVALID
      const badCorsPatch = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/system/config', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ corsAllowedOrigins: ['*'] }),
        }),
        env,
      );
      expect(badCorsPatch.status).toBe(400);
      expect(((await badCorsPatch.json()) as { error: { code: string } }).error.code).toBe(
        'CONFIG_INVALID',
      );

      const badHostPatch = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/system/config', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ allowedUpstreamHosts: ['169.254.169.254'] }),
        }),
        env,
      );
      expect(badHostPatch.status).toBe(400);

      // Provider health check
      const healthCheckRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/system/providers/gemini/health-check', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(healthCheckRes.status).toBe(200);
      expect(((await healthCheckRes.json()) as { ok: boolean }).ok).toBe(true);

      // Overview returns KPIs + all 5 chart series
      const overviewRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/overview?range=7d', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as {
        range: string;
        kpis: { totalUsers: number };
        activeDefaults: { fastModelId: string; deepModelId: string };
        series: {
          dailyUsage: unknown[];
          usageByModel: unknown[];
          storageGrowth: unknown[];
          errorBreakdown: { timeline: unknown[]; byCode: unknown[] };
          modeShare: { trend: unknown[] };
        };
      };
      expect(overview.range).toBe('7d');
      expect(overview.kpis.totalUsers).toBeGreaterThanOrEqual(2);
      expect(overview.activeDefaults.fastModelId).toBe('gemini-flash-lite-latest');
      expect(overview.series.dailyUsage).toHaveLength(7);
      expect(overview.series.storageGrowth).toHaveLength(7);
      expect(overview.series.errorBreakdown.timeline).toHaveLength(7);
      expect(overview.series.modeShare.trend).toHaveLength(7);

      // Audit logs captured mutations with 5W fields
      const auditRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/audit-logs?page=1&pageSize=50', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as {
        items: Array<{ action: string; actorEmail: string; outcome: string }>;
      };
      expect(auditBody.items.some((i) => i.action === 'model.create')).toBe(true);
      expect(auditBody.items.some((i) => i.action === 'content.rebalance_lecture')).toBe(true);
      expect(auditBody.items.some((i) => i.outcome === 'denied')).toBe(true);

      // Error logs recorded sanitized 4xx errors without secrets
      const errRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/errors', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
      );
      expect(errRes.status).toBe(200);
      const errBody = (await errRes.json()) as {
        items: Array<{ errorCode: string; requestId: string }>;
      };
      expect(errBody.items.length).toBeGreaterThan(0);
      expect(errBody.items.some((e) => e.errorCode === 'SELF_ACTION_BLOCKED')).toBe(true);
    } finally {
      db.close();
    }
  });

  test('overview & audio joins do not truncate past 100 rows and empty bound R2 reports missing_blob accurately', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const emptyBoundBucket = new InMemoryR2Bucket();
    const worker = createCloudBackboneWorker({
      clock: () => FIXED_NOW,
      logSink: () => {},
    });

    const privateJwkJson = await generateTestEs256PrivateJwkJson('scale-kid');
    const env: WorkerEnv = {
      DB: db,
      R2_AUDIO: emptyBoundBucket,
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'AdminStrongPassword!2026',
    };

    try {
      const adminLogin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: 'admin@keyleaf.dev',
              password: 'AdminStrongPassword!2026',
            }),
          }),
          env,
        )
      ).json()) as { accessToken: string };

      // Seed 105 users + 105 courses + 105 lectures directly in D1 to test >100 row scale.
      let lastUid = '';
      let lastLecId = '';
      for (let i = 1; i <= 105; i += 1) {
        const suffix = String(i).padStart(12, '0');
        const uid = `aaaaaaaa-aaaa-4aaa-8aaa-${suffix}`;
        const courseId = `course-${i}`;
        const lecId = `lec-${i}`;
        lastUid = uid;
        lastLecId = lecId;
        const ts = FIXED_NOW - i * 1000;
        db.sqlite.run(
          `INSERT INTO users (id, email, display_name, role, status, access_mode, monthly_request_limit, monthly_token_limit, r2_storage_limit_bytes, monthly_requests_used, monthly_tokens_used, quota_reset_at, created_at, updated_at)
           VALUES (?, ?, ?, 'user', 'active', 'hosted', 2000, 5000000, 1073741824, 0, 0, ?, ?, ?)`,
          uid,
          `user${i}@keyleaf.dev`,
          `User ${i}`,
          ts,
          ts,
          ts,
        );
        db.sqlite.run(
          `INSERT INTO courses (id, user_id, title, color_hex, glossary_hint, created_at, updated_at)
           VALUES (?, ?, ?, '#2563EB', '', ?, ?)`,
          courseId,
          uid,
          `Course ${i}`,
          ts,
          ts,
        );
        db.sqlite.run(
          `INSERT INTO lectures (id, user_id, course_id, title, started_at, duration_ms, status, rebalance_epoch, updated_at)
           VALUES (?, ?, ?, ?, ?, 60000, 'COMPLETED', 0, ?)`,
          lecId,
          uid,
          courseId,
          `Lecture ${i}`,
          ts,
          ts,
        );
      }

      // Insert 1 audio_objects DB row for the 105th user/lecture while bound R2 bucket has 0 blobs.
      db.sqlite.run(
        `INSERT INTO audio_objects (user_id, lecture_id, r2_key, size_bytes, sha256_hex, duration_ms, created_at, updated_at)
         VALUES (?, ?, ?, 4096, ?, 60000, ?, ?)`,
        lastUid,
        lastLecId,
        `audio/${lastUid}/${lastLecId}.ogg`,
        'a'.repeat(64),
        FIXED_NOW,
        FIXED_NOW,
      );

      const overviewRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/overview?range=30d', {
          headers: { Authorization: `Bearer ${adminLogin.accessToken}` },
        }),
        env,
      );
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as {
        kpis: { totalUsers: number; lecturesRecorded: number };
      };
      expect(overview.kpis.totalUsers).toBe(106); // 105 seeded + 1 admin
      expect(overview.kpis.lecturesRecorded).toBe(105);

      const audioRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/content/audio', {
          headers: { Authorization: `Bearer ${adminLogin.accessToken}` },
        }),
        env,
      );
      expect(audioRes.status).toBe(200);
      const audioBody = (await audioRes.json()) as {
        items: Array<{ state: string; ownerEmail: string | null; lectureTitle: string | null }>;
        summary: { missingBlobCount: number; totalObjects: number };
      };
      expect(audioBody.summary.totalObjects).toBe(1);
      expect(audioBody.summary.missingBlobCount).toBe(1);
      expect(audioBody.items[0]?.state).toBe('missing_blob');
      expect(audioBody.items[0]?.ownerEmail).toBe('user105@keyleaf.dev');
      expect(audioBody.items[0]?.lectureTitle).toBe('Lecture 105');
    } finally {
      db.close();
    }
  });

  test('DR security regressions: CRITICAL-01 local auth gating, HIGH-04 external demotion/unverified email/bootstrap, HIGH-05 refresh rotation/reuse/logout, HIGH-06 fail-closed store', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const extKeys = await generateEs256KeyPair('ext-kid-sec');
    const extIssuer = 'https://sec-proj.supabase.co/auth/v1';
    const privateJwkJson = await generateTestEs256PrivateJwkJson('sec-local-kid');
    let now = FIXED_NOW;
    const worker = createCloudBackboneWorker({
      clock: () => now,
      jwksResolver: async () => ({ keys: [extKeys.publicJwk] }),
      logSink: () => {},
    });

    try {
      // CRITICAL-01: Without AUTH_JWT_PRIVATE_JWK on Supabase deployment (even in test env), /v1/auth/* returns 403!
      const supaOnlyEnv: WorkerEnv = {
        DB: db,
        ENVIRONMENT: 'test',
        SUPABASE_ISSUER: extIssuer,
        SUPABASE_AUDIENCE: 'authenticated',
      };
      const blockedReg = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'bypass@evil.test', password: 'Password123!' }),
        }),
        supaOnlyEnv,
      );
      expect(blockedReg.status).toBe(403);

      const blockedJwks = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/.well-known/jwks.json'),
        supaOnlyEnv,
      );
      expect(blockedJwks.status).toBe(403);

      // CRITICAL-01: Rejected AUTH_JWT_PRIVATE_JWK import clears cache so subsequent valid JWK works.
      const badKeyEnv: WorkerEnv = {
        DB: db,
        ENVIRONMENT: 'production',
        AUTH_JWT_PRIVATE_JWK: '{not-valid-json',
      };
      const badKeyRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/.well-known/jwks.json'),
        badKeyEnv,
      );
      expect(badKeyRes.status).toBe(500);

      const goodKeyEnv: WorkerEnv = {
        DB: db,
        ENVIRONMENT: 'production',
        AUTH_JWT_PRIVATE_JWK: privateJwkJson,
        AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth/',
        SUPABASE_ISSUER: extIssuer,
        SUPABASE_AUDIENCE: 'authenticated',
        ADMIN_BOOTSTRAP_EMAIL: 'boss@keyleaf.dev',
        ADMIN_BOOTSTRAP_PASSWORD: 'BossPassword!2026',
        ADMIN_BOOTSTRAP_SECRET: 'super-secret-bootstrap-token-1234',
        ADMIN_EMAILS: 'ext-admin@keyleaf.dev,appmeta-admin@keyleaf.dev',
      };
      const recoveredJwks = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/.well-known/jwks.json'),
        goodKeyEnv,
      );
      expect(recoveredJwks.status).toBe(200);

      // HIGH-06: Production Worker without DB (Supabase-only) fails closed with 503 (never InMemoryAdminStore).
      const prodWorkerNoDeps = createCloudBackboneWorker({ clock: () => now, logSink: () => {} });
      const noDbRes = await prodWorkerNoDeps.fetch(
        new Request('https://api.keyleaf.dev/v1/models'),
        {
          ENVIRONMENT: 'production',
          SUPABASE_URL: 'https://demo.supabase.co',
          SUPABASE_ANON_KEY: 'anon-key',
          SUPABASE_ISSUER: extIssuer,
        },
      );
      expect(noDbRes.status).toBe(503);
      expect(((await noDbRes.json()) as { error: { code: string } }).error.code).toBe(
        'SERVICE_UNAVAILABLE',
      );

      // HIGH-04: Bootstrap secret uses distinct principal (no email collision with ADMIN_BOOTSTRAP_EMAIL login!).
      const bootSecretRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/me', {
          headers: { 'X-Admin-Bootstrap-Secret': 'super-secret-bootstrap-token-1234' },
        }),
        goodKeyEnv,
      );
      expect(bootSecretRes.status).toBe(200);
      const bootMe = (await bootSecretRes.json()) as { userId: string; email: string };
      expect(bootMe.email).toBe('bootstrap-system@keyleaf.local');

      // Login via ADMIN_BOOTSTRAP_EMAIL + ADMIN_BOOTSTRAP_PASSWORD succeeds without 409 collision!
      const bootPassLogin = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'boss@keyleaf.dev', password: 'BossPassword!2026' }),
        }),
        goodKeyEnv,
      );
      expect(bootPassLogin.status).toBe(200);
      const bossSession = (await bootPassLogin.json()) as {
        accessToken: string;
        refreshToken: string;
        user: { id: string };
      };

      // Suspending BOOTSTRAP_ADMIN_UUID blocks X-Admin-Bootstrap-Secret with 403 USER_SUSPENDED!
      const suspendBoot = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${bootMe.userId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${bossSession.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ status: 'suspended', suspendedReason: 'Rotated out' }),
        }),
        goodKeyEnv,
      );
      expect(suspendBoot.status).toBe(200);

      const suspendedBootCall = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/me', {
          headers: { 'X-Admin-Bootstrap-Secret': 'super-secret-bootstrap-token-1234' },
        }),
        goodKeyEnv,
      );
      expect(suspendedBootCall.status).toBe(403);

      // HIGH-04: External Supabase JWT with UNVERIFIED email matching ADMIN_EMAILS is NOT promoted to admin!
      const nowSec = Math.floor(now / 1000);
      const unverifiedUid = '22222222-2222-4222-8222-222222222222';
      const unverifiedJwt = await signEs256Jwt(
        {
          iss: extIssuer,
          aud: 'authenticated',
          sub: unverifiedUid,
          email: 'ext-admin@keyleaf.dev',
          email_verified: false,
          role: 'authenticated',
          iat: nowSec - 5,
          exp: nowSec + 3600,
        },
        extKeys,
      );
      const unverifiedAdminAttempt = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/me', {
          headers: { Authorization: `Bearer ${unverifiedJwt}` },
        }),
        goodKeyEnv,
      );
      expect(unverifiedAdminAttempt.status).toBe(403);

      // External Supabase JWT with VERIFIED email matching ADMIN_EMAILS IS hydrated as admin,
      // AND demoting them in DB immediately revokes admin access (DB role is authoritative!).
      const verifiedUid = '33333333-3333-4333-8333-333333333333';
      const verifiedJwt = await signEs256Jwt(
        {
          iss: extIssuer,
          aud: 'authenticated',
          sub: verifiedUid,
          email: 'ext-admin@keyleaf.dev',
          email_verified: true,
          app_metadata: { role: 'admin' },
          role: 'authenticated',
          iat: nowSec - 5,
          exp: nowSec + 3600,
        },
        extKeys,
      );
      const verifiedAdminCall = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/me', {
          headers: { Authorization: `Bearer ${verifiedJwt}` },
        }),
        goodKeyEnv,
      );
      expect(verifiedAdminCall.status).toBe(200);

      // Demote external admin to regular user in DB
      const demoteRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${verifiedUid}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${bossSession.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ role: 'user' }),
        }),
        goodKeyEnv,
      );
      expect(demoteRes.status).toBe(200);

      // Same external JWT with app_metadata.role='admin' & ADMIN_EMAILS MUST now be rejected (403)!
      const postDemoteCall = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/me', {
          headers: { Authorization: `Bearer ${verifiedJwt}` },
        }),
        goodKeyEnv,
      );
      expect(postDemoteCall.status).toBe(403);

      // MEDIUM-05: Last active admin guard + HIGH-05 suspend auto-revokes refresh tokens + /revoke-sessions!
      const activeCount = await new D1AdminStore(db).countActiveAdmins();
      expect(activeCount).toBe(1); // Only boss is active admin now

      // Revoke sessions endpoint works for an admin targeting a user (HIGH-05)
      const revokeRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${verifiedUid}/revoke-sessions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bossSession.accessToken}` },
        }),
        goodKeyEnv,
      );
      expect(revokeRes.status).toBe(200);
      expect(((await revokeRes.json()) as { revoked: boolean }).revoked).toBe(true);

      // Re-activate bootMe (now 2 active admins: boss + bootMe), then suspend boss -> succeeds (1 left)
      // AND automatically revokes bossSession.refreshToken (HIGH-05)!
      await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${bootMe.userId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${bossSession.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ status: 'active' }),
        }),
        goodKeyEnv,
      );
      const suspendBoss = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${bossSession.user.id}`, {
          method: 'PATCH',
          headers: {
            'X-Admin-Bootstrap-Secret': 'super-secret-bootstrap-token-1234',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ status: 'suspended' }),
        }),
        goodKeyEnv,
      );
      expect(suspendBoss.status).toBe(200);

      // Re-activate boss -> old refresh token from before suspension MUST stay revoked (401)!
      await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${bossSession.user.id}`, {
          method: 'PATCH',
          headers: {
            'X-Admin-Bootstrap-Secret': 'super-secret-bootstrap-token-1234',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ status: 'active' }),
        }),
        goodKeyEnv,
      );
      const oldRefreshAfterSuspend = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: bossSession.refreshToken }),
        }),
        goodKeyEnv,
      );
      expect(oldRefreshAfterSuspend.status).toBe(401);

      // Suspend bootMe so boss is again the sole active admin, then verify LAST_ADMIN_BLOCKED via direct actor mismatch.
      await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${bootMe.userId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${bossSession.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ status: 'suspended' }),
        }),
        goodKeyEnv,
      );
      // Re-login boss to get a fresh active refresh token family for rotation/reuse tests.
      const bossSession2 = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'boss@keyleaf.dev', password: 'BossPassword!2026' }),
          }),
          goodKeyEnv,
        )
      ).json()) as { accessToken: string; refreshToken: string; user: { id: string } };

      // HIGH-05: Refresh token single-use rotation, reuse detection revoking family, and POST /v1/auth/logout!
      const rot1Res = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: bossSession2.refreshToken }),
        }),
        goodKeyEnv,
      );
      expect(rot1Res.status).toBe(200);
      const rot1Body = (await rot1Res.json()) as { refreshToken: string; accessToken: string };
      expect(rot1Body.refreshToken).not.toBe(bossSession2.refreshToken);

      // Replay old rotated refresh token -> 401 AND revokes entire family (invalidating rot1Body.refreshToken too!)
      const replayRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: bossSession2.refreshToken }),
        }),
        goodKeyEnv,
      );
      expect(replayRes.status).toBe(401);

      const childAfterReuse = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: rot1Body.refreshToken }),
        }),
        goodKeyEnv,
      );
      expect(childAfterReuse.status).toBe(401);

      // Fresh login -> POST /v1/auth/logout revokes session immediately!
      const freshLogin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'boss@keyleaf.dev', password: 'BossPassword!2026' }),
          }),
          goodKeyEnv,
        )
      ).json()) as { accessToken: string; refreshToken: string };

      const logoutRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/logout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: freshLogin.refreshToken }),
        }),
        goodKeyEnv,
      );
      expect(logoutRes.status).toBe(200);

      const refreshAfterLogout = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: freshLogin.refreshToken }),
        }),
        goodKeyEnv,
      );
      expect(refreshAfterLogout.status).toBe(401);
    } finally {
      db.close();
    }
  });

  test('DR security regressions: HIGH-01 atomic D1 CAS race, HIGH-03 pre-auth throttling & XFF anti-spoof, MEDIUM-04/05 & LOW-01/04', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwkJson = await generateTestEs256PrivateJwkJson('cas-kid');
    const now = FIXED_NOW;
    const uid = '44444444-4444-4444-8444-444444444444';

    try {
      // HIGH-01: Interleave a user_edit_block between AI's initial block SELECT and atomic UPDATE!
      const directBackend = new D1SyncStorageBackend(db, () => now);
      await directBackend.applyOp(uid, {
        clientOpId: 'seed-lec-cas',
        lectureId: 'lec-cas',
        entityId: 'lec-cas',
        opKind: 'upsert_lecture',
        actor: 'user',
        payload: { title: 'CAS Race Lecture' },
      });
      await directBackend.applyOp(uid, {
        clientOpId: 'seed-blk-cas',
        lectureId: 'lec-cas',
        entityId: 'blk-cas',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        payload: { sortKey: 'V', contentMd: 'Initial AI draft', status: 'draft' },
      });

      let raceInjected = false;
      const racingDb: D1DatabaseLike = {
        prepare(query: string) {
          const inner = db.prepare(query);
          if (!raceInjected && query.includes('UPDATE note_blocks') && query.includes('revision = ?')) {
            return {
              bind(...values: unknown[]) {
                const bound = inner.bind(...values);
                return {
                  ...bound,
                  async run<T = Record<string, unknown>>() {
                    if (!raceInjected) {
                      raceInjected = true;
                      // Concurrently lock the block as user right before AI UPDATE executes!
                      await directBackend.applyOp(uid, {
                        clientOpId: 'user-race-lock',
                        lectureId: 'lec-cas',
                        entityId: 'blk-cas',
                        opKind: 'user_edit_block',
                        actor: 'user',
                        baseRevision: 1,
                        payload: { contentMd: 'User locked content MUST survive' },
                      });
                    }
                    return bound.run<T>();
                  },
                };
              },
              first: inner.first.bind(inner),
              run: inner.run.bind(inner),
              all: inner.all.bind(inner),
            };
          }
          return inner;
        },
        batch: db.batch.bind(db),
        exec: db.exec.bind(db),
      };

      const racingBackend = new D1SyncStorageBackend(racingDb, () => now);
      const aiRaceResult = await racingBackend.applyOp(uid, {
        clientOpId: 'ai-stale-overwrite',
        lectureId: 'lec-cas',
        entityId: 'blk-cas',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        payload: { contentMd: 'Stale AI overwrite attempt' },
      });
      expect(aiRaceResult.outcome).toBe('CONFLICT');
      expect(aiRaceResult.conflictReason).toBe('USER_LOCKED');
      expect(aiRaceResult.revision).toBe(2);

      // Verify user's locked content survived AND no rogue sync_ops row was logged for ai-stale-overwrite!
      const blocksAfter = await directBackend.listBlocks(uid, 'lec-cas');
      expect(blocksAfter[0]?.status).toBe('user_locked');
      expect(blocksAfter[0]?.contentMd).toBe('User locked content MUST survive');
      const pulled = await directBackend.pullOps(uid, 0, 50);
      expect(pulled.ops.some((o) => o.clientOpId === 'ai-stale-overwrite')).toBe(false);

      // HIGH-01: Concurrent rebalanceLecture epoch race rejects stale worker with 409 SYNC_STALE_CHANGE!
      let rebalanceRaceInjected = false;
      const rebalanceRaceDb: D1DatabaseLike = {
        prepare(query: string) {
          const inner = db.prepare(query);
          if (!rebalanceRaceInjected && query.includes('rebalance_epoch = ?')) {
            return {
              bind(...values: unknown[]) {
                const bound = inner.bind(...values);
                return {
                  ...bound,
                  async run<T = Record<string, unknown>>() {
                    if (!rebalanceRaceInjected) {
                      rebalanceRaceInjected = true;
                      await directBackend.rebalanceLecture(uid, 'lec-cas');
                    }
                    return bound.run<T>();
                  },
                };
              },
              first: inner.first.bind(inner),
              run: inner.run.bind(inner),
              all: inner.all.bind(inner),
            };
          }
          return inner;
        },
        batch: db.batch.bind(db),
        exec: db.exec.bind(db),
      };
      await expect(
        new D1SyncStorageBackend(rebalanceRaceDb, () => now).rebalanceLecture(uid, 'lec-cas'),
      ).rejects.toThrow(CloudApiError);

      // MEDIUM-04: Invalid studio_preferences enums fall back safely instead of throwing SQLite CHECK 500!
      const badPrefRes = await directBackend.applyOp(uid, {
        clientOpId: 'pref-bad-enum',
        lectureId: '',
        entityId: 'prefs-1',
        opKind: 'update_preferences',
        actor: 'user',
        payload: {
          summaryStyle: 'invalid_style' as never,
          finalReviewDepth: 'invalid_depth' as never,
          capturePace: 'warp_speed' as never,
          micSensitivity: 250,
        },
      });
      expect(badPrefRes.outcome).toBe('APPLIED');

      // HIGH-03, MEDIUM-03, MEDIUM-05, LOW-01: Worker route hardening checks
      const worker = createCloudBackboneWorker({ clock: () => now, logSink: () => {} });
      const env: WorkerEnv = {
        DB: db,
        ENVIRONMENT: 'production',
        AUTH_JWT_PRIVATE_JWK: privateJwkJson,
        ADMIN_BOOTSTRAP_EMAIL: 'admin@keyleaf.dev',
        ADMIN_BOOTSTRAP_PASSWORD: 'AdminPassword!2026',
        ADMIN_BOOTSTRAP_SECRET: 'bootstrap-secret-value-9999',
        ALLOWED_ORIGINS: 'https://old.keyleaf.dev,https://keep.keyleaf.dev',
        MAX_JSON_BODY_BYTES: '1048576',
      };

      const adminIp = ['198', '51', '100', '1'].join('.');
      const otherIp = ['198', '51', '100', '55'].join('.');

      const adminLogin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': adminIp },
            body: JSON.stringify({ email: 'admin@keyleaf.dev', password: 'AdminPassword!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string; user: { id: string } };

      // Tighten authPerMin to 2, update CORS (removing old.keyleaf.dev), and lower maxJsonBodyBytes via admin config
      const cfgPatchRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/system/config', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminLogin.accessToken}`,
            'Content-Type': 'application/json',
            'cf-connecting-ip': adminIp,
          },
          body: JSON.stringify({
            corsAllowedOrigins: ['https://keep.keyleaf.dev'],
            rateLimits: { authPerMin: 2 },
            uploadCaps: { maxJsonBodyBytes: 2048 },
            allowedUpstreamHosts: ['generativelanguage.googleapis.com'],
          }),
        }),
        env,
      );
      expect(cfgPatchRes.status).toBe(200);

      // MEDIUM-05: Audit log for system.update_config records allowedUpstreamHosts, defaultUserQuotas, and uploadCaps!
      const auditRes = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/audit-logs?action=system.update_config', {
            headers: { Authorization: `Bearer ${adminLogin.accessToken}`, 'cf-connecting-ip': adminIp },
          }),
          env,
        )
      ).json()) as { items: Array<{ afterState: Record<string, unknown> | null }> };
      expect(auditRes.items[0]?.afterState?.['allowedUpstreamHosts']).toEqual([
        'generativelanguage.googleapis.com',
      ]);
      expect(auditRes.items[0]?.afterState?.['uploadCaps']).toBeDefined();
      expect(auditRes.items[0]?.afterState?.['defaultUserQuotas']).toBeDefined();

      // MEDIUM-03: Removing origin via Admin Portal blocks old.keyleaf.dev (no union with env.ALLOWED_ORIGINS)!
      const removedOriginRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/health', {
          headers: { Origin: 'https://old.keyleaf.dev' },
        }),
        env,
      );
      expect(removedOriginRes.status).toBe(403);

      // MEDIUM-03: Static asset responses carry hardened security headers (CSP, X-Frame-Options, nosniff, HSTS)!
      const envWithAssets: WorkerEnv = {
        ...env,
        ASSETS: {
          fetch: async () =>
            new Response('<html><body>Keyleaf</body></html>', {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }),
        },
      };
      const assetRes = await worker.fetch(new Request('https://api.keyleaf.dev/'), envWithAssets);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('X-Frame-Options')).toBe('DENY');
      expect(assetRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(assetRes.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
      expect(assetRes.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');

      // MEDIUM-05: Demoting or deleting the sole active admin is blocked with 400 LAST_ADMIN_BLOCKED!
      const directStore = new D1AdminStore(db, { clock: () => now });
      const targetUrl = new URL(`https://api.keyleaf.dev/v1/admin/users/${adminLogin.user.id}`);
      const baseAdminCtx = {
        rawPath: targetUrl.pathname,
        url: targetUrl,
        env,
        actor: {
          userId: '99999999-9999-4999-8999-999999999999',
          email: 'peer-admin@keyleaf.dev',
          displayName: 'Peer Admin',
          sourceIp: adminIp,
        },
        store: directStore,
        syncEngine: new OpLogSyncEngine(directBackend),
        synthesisModule: new NoteSynthesisModule({ geminiApiKey: 'placeholder' }),
        clock: () => now,
      };
      let demoteErr: unknown = null;
      try {
        await handleAdminRequest({
          ...baseAdminCtx,
          request: new Request(targetUrl.toString(), { method: 'PATCH' }),
          readJsonBody: async () => ({ role: 'user' }),
        });
      } catch (err) {
        demoteErr = err;
      }
      expect(demoteErr).toBeInstanceOf(CloudApiError);
      expect((demoteErr as CloudApiError).status).toBe(400);
      expect((demoteErr as CloudApiError).code).toBe('LAST_ADMIN_BLOCKED');

      let deleteErr: unknown = null;
      try {
        await handleAdminRequest({
          ...baseAdminCtx,
          request: new Request(targetUrl.toString(), { method: 'DELETE' }),
          readJsonBody: async () => ({}),
        });
      } catch (err) {
        deleteErr = err;
      }
      expect(deleteErr).toBeInstanceOf(CloudApiError);
      expect((deleteErr as CloudApiError).status).toBe(400);
      expect((deleteErr as CloudApiError).code).toBe('LAST_ADMIN_BLOCKED');

      // MEDIUM-05: Admin-configured uploadCaps.maxJsonBodyBytes (2048) overrides env.MAX_JSON_BODY_BYTES (1 MiB)!
      const bigBodyRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': otherIp },
          body: JSON.stringify({ email: 'a@b.dev', password: 'x'.repeat(2500) }),
        }),
        env,
      );
      expect(bigBodyRes.status).toBe(413);

      // LOW-01: Invalid sort or trailing garbage in page returns 400 INVALID_REQUEST!
      const badSortRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/users?sort=drop_table', {
          headers: { Authorization: `Bearer ${adminLogin.accessToken}`, 'cf-connecting-ip': adminIp },
        }),
        env,
      );
      expect(badSortRes.status).toBe(400);

      const badPageRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/users?page=1abc', {
          headers: { Authorization: `Bearer ${adminLogin.accessToken}`, 'cf-connecting-ip': adminIp },
        }),
        env,
      );
      expect(badPageRes.status).toBe(400);

      // HIGH-03: Pre-auth throttling on /v1/admin/* blocks bootstrap-secret brute force even with rotating X-Forwarded-For!
      let throttled = false;
      for (let i = 0; i < 4; i += 1) {
        const spoofedXff = ['203', '0', '113', String(i + 1)].join('.');
        const bruteRes = await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/me', {
            headers: {
              'X-Admin-Bootstrap-Secret': `wrong-secret-guess-${i}-xxxx`,
              'X-Forwarded-For': spoofedXff, // Spoofed header MUST be ignored!
            },
          }),
          env,
        );
        if (bruteRes.status === 429) throttled = true;
      }
      expect(throttled).toBe(true);

      // HIGH-03: Unauthenticated 404 flood does NOT write rows to server_error_logs!
      const beforeErrCount = (
        (await (
          await worker.fetch(
            new Request('https://api.keyleaf.dev/v1/admin/errors', {
              headers: { Authorization: `Bearer ${adminLogin.accessToken}`, 'cf-connecting-ip': adminIp },
            }),
            env,
          )
        ).json()) as { pagination: { total: number } }
      ).pagination.total;

      for (let i = 0; i < 5; i += 1) {
        const nfRes = await worker.fetch(
          new Request(`https://api.keyleaf.dev/v1/nonexistent-${i}`),
          env,
        );
        expect(nfRes.status).toBe(404);
      }

      const afterErrCount = (
        (await (
          await worker.fetch(
            new Request('https://api.keyleaf.dev/v1/admin/errors', {
              headers: { Authorization: `Bearer ${adminLogin.accessToken}`, 'cf-connecting-ip': adminIp },
            }),
            env,
          )
        ).json()) as { pagination: { total: number } }
      ).pagination.total;
      expect(afterErrCount).toBe(beforeErrCount);

      // HIGH-07: SQL pushdown in listErrorLogs finds an older error row beyond 2,005 newer rows!
      const adminStoreDirect = new D1AdminStore(db, { clock: () => now });
      await adminStoreDirect.appendErrorLog({
        requestId: 'req-ancient-500',
        route: '/v1/synthesis/rebuild',
        method: 'POST',
        statusCode: 500,
        errorCode: 'ANCIENT_NEEDLE',
        severity: 'error',
        latencyMs: 42,
        summary: 'Historical critical error',
        createdAt: now - 500_000,
      });
      const insertNoise = db.sqlite.query(
        `INSERT INTO server_error_logs (request_id, route, method, status_code, error_code, severity, latency_ms, summary, created_at)
         VALUES (?, '/v1/sync/ops', 'POST', 400, 'NOISE_400', 'warn', 5, 'noise', ?)`,
      );
      db.sqlite.transaction(() => {
        for (let i = 0; i < 2005; i += 1) {
          insertNoise.run(`req-noise-${i}`, now - 1000 + i);
        }
      })();
      const needleRes = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/errors?code=ANCIENT_NEEDLE', {
            headers: { Authorization: `Bearer ${adminLogin.accessToken}`, 'cf-connecting-ip': adminIp },
          }),
          env,
        )
      ).json()) as { items: Array<{ errorCode: string }>; pagination: { total: number } };
      expect(needleRes.pagination.total).toBe(1);
      expect(needleRes.items[0]?.errorCode).toBe('ANCIENT_NEEDLE');

      // HIGH-07: Expired rate_limit_buckets pruning works cleanly.
      const pruned = await adminStoreDirect.pruneExpiredRateLimitBuckets(now + 10_000);
      expect(pruned).toBeGreaterThan(0);

      // Sonar S8786 / linear helpers verification
      expect(stripTrailingSlashes('https://example.com///')).toBe('https://example.com');
      expect(isValidEmail('user@sub.keyleaf.dev')).toBe(true);
      expect(isValidEmail('user@example.c')).toBe(false);

      // LOW-04: JWKS fetcher force-refreshes when an unknown kid appears after key rotation!
      const key1 = await generateEs256KeyPair('rot-kid-1');
      const key2 = await generateEs256KeyPair('rot-kid-2');
      let jwksCalls = 0;
      let jwksClock = FIXED_NOW;
      const fetcher = createJwksFetcher({
        jwksUrl: 'https://demo.supabase.co/auth/v1/.well-known/jwks.json',
        allowedHosts: ['demo.supabase.co'],
        cacheTtlMs: 300_000,
        minRefreshIntervalMs: 1_000,
        clock: () => jwksClock,
        fetchFn: (async () => {
          jwksCalls += 1;
          const keys = jwksCalls === 1 ? [key1.publicJwk] : [key1.publicJwk, key2.publicJwk];
          return new Response(JSON.stringify({ keys }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof fetch,
      });

      const tok1 = await signEs256Jwt(
        {
          iss: 'https://demo.supabase.co/auth/v1',
          aud: 'authenticated',
          sub: uid,
          role: 'authenticated',
          iat: Math.floor(jwksClock / 1000) - 5,
          exp: Math.floor(jwksClock / 1000) + 3600,
        },
        key1,
      );
      await verifySupabaseJwt(
        tok1,
        { issuer: 'https://demo.supabase.co/auth/v1', audience: 'authenticated', jwks: fetcher },
        () => jwksClock,
      );
      expect(jwksCalls).toBe(1);

      jwksClock += 2_000; // Still well inside 5-min cache TTL, past 1s refresh cooldown
      const tok2 = await signEs256Jwt(
        {
          iss: 'https://demo.supabase.co/auth/v1',
          aud: 'authenticated',
          sub: uid,
          role: 'authenticated',
          iat: Math.floor(jwksClock / 1000) - 5,
          exp: Math.floor(jwksClock / 1000) + 3600,
        },
        key2,
      );
      const verified2 = await verifySupabaseJwt(
        tok2,
        { issuer: 'https://demo.supabase.co/auth/v1', audience: 'authenticated', jwks: fetcher },
        () => jwksClock,
      );
      expect(verified2.sub).toBe(uid);
      expect(jwksCalls).toBe(2);
    } finally {
      db.close();
    }
  });

  test('Bucket C security regressions: C-1 user_metadata spoofing blocked, C-2 revoked refresh token logout isolation, MISSED-2 strict CORS origin, C-4 bounded stream helpers', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwkJson = await generateTestEs256PrivateJwkJson('bucket-c-kid');
    const extKeys = await generateEs256KeyPair('ext-bucket-c');
    const extIssuer = 'https://bucket-c.supabase.co/auth/v1';
    const now = FIXED_NOW;
    const nowSec = Math.floor(now / 1000);

    try {
      const worker = createCloudBackboneWorker({
        clock: () => now,
        jwksResolver: async () => ({ keys: [extKeys.publicJwk] }),
        logSink: () => {},
      });
      const env: WorkerEnv = {
        DB: db,
        AUTH_JWT_PRIVATE_JWK: privateJwkJson,
        SUPABASE_ISSUER: extIssuer,
        SUPABASE_AUDIENCE: 'authenticated',
        ADMIN_BOOTSTRAP_EMAIL: 'boss@keyleaf.dev',
        ADMIN_BOOTSTRAP_PASSWORD: 'BossPassword!2026',
        ADMIN_EMAILS: 'ext-admin@keyleaf.dev,appmeta-admin@keyleaf.dev',
      };

      // C-1: Client-writable user_metadata.email_verified MUST NOT promote an external user to admin!
      const spoofedUid = '55555555-5555-4555-8555-555555555555';
      const spoofedUserMetaJwt = await signEs256Jwt(
        {
          iss: extIssuer,
          aud: 'authenticated',
          sub: spoofedUid,
          email: 'ext-admin@keyleaf.dev',
          user_metadata: { email_verified: true },
          role: 'authenticated',
          iat: nowSec - 5,
          exp: nowSec + 3600,
        },
        extKeys,
      );
      const spoofedAdminRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/me', {
          headers: { Authorization: `Bearer ${spoofedUserMetaJwt}` },
        }),
        env,
      );
      expect(spoofedAdminRes.status).toBe(403);

      // Hydrating via /v1/auth/me with user_metadata.email_verified MUST persist role='user', never 'admin'.
      const spoofedMeRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/me', {
          headers: { Authorization: `Bearer ${spoofedUserMetaJwt}` },
        }),
        env,
      );
      expect(spoofedMeRes.status).toBe(200);
      const spoofedMe = (await spoofedMeRes.json()) as { role: string };
      expect(spoofedMe.role).toBe('user');

      // Server-controlled app_metadata.email_verified=true DOES satisfy verified-email check for ADMIN_EMAILS.
      const appMetaAdminUid = '66666666-6666-4666-8666-666666666666';
      const appMetaVerifiedJwt = await signEs256Jwt(
        {
          iss: extIssuer,
          aud: 'authenticated',
          sub: appMetaAdminUid,
          email: 'appmeta-admin@keyleaf.dev',
          app_metadata: { email_verified: true },
          role: 'authenticated',
          iat: nowSec - 5,
          exp: nowSec + 3600,
        },
        extKeys,
      );
      const appMetaAdminRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/me', {
          headers: { Authorization: `Bearer ${appMetaVerifiedJwt}` },
        }),
        env,
      );
      expect(appMetaAdminRes.status).toBe(200);

      // C-2: Multi-device refresh token isolation on POST /v1/auth/logout (both D1 and InMemory stores).
      const memWorker = createCloudBackboneWorker({
        adminStore: new InMemoryAdminStore({ clock: () => now }),
        syncEngine: new OpLogSyncEngine(new InMemorySyncStorageBackend(() => now)),
        clock: () => now,
        logSink: () => {},
      });
      const loginBoss = async (targetWorker: typeof worker, targetEnv: WorkerEnv) => {
        const res = await targetWorker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'boss@keyleaf.dev', password: 'BossPassword!2026' }),
          }),
          targetEnv,
        );
        expect(res.status).toBe(200);
        return (await res.json()) as { accessToken: string; refreshToken: string; user: { id: string } };
      };

      const memEnv: WorkerEnv = {
        AUTH_JWT_PRIVATE_JWK: privateJwkJson,
        ADMIN_BOOTSTRAP_EMAIL: 'boss@keyleaf.dev',
        ADMIN_BOOTSTRAP_PASSWORD: 'BossPassword!2026',
      };

      const localKeyBundle = await importEs256SigningKey(privateJwkJson);

      for (const [targetWorker, targetEnv] of [
        [worker, env],
        [memWorker, memEnv],
      ] as const) {
        const deviceA = await loginBoss(targetWorker, targetEnv);
        const deviceB = await loginBoss(targetWorker, targetEnv);
        const deviceC = await loginBoss(targetWorker, targetEnv);

        // An untracked refresh token signed with the Worker key (jti absent from refresh_tokens)
        // MUST fail closed (401) for both single-session and allSessions logout.
        const untrackedRefreshToken = await signEs256Jwt(
          {
            iss: 'https://auth.keyleaf.local/v1/auth',
            aud: 'authenticated',
            sub: deviceA.user.id,
            token_use: 'refresh',
            jti: '99999999-9999-4999-8999-999999999999',
            iat: nowSec - 5,
            exp: nowSec + 3600,
          },
          localKeyBundle,
        );
        for (const allSessions of [false, true]) {
          const untrackedLogout = await targetWorker.fetch(
            new Request('https://api.keyleaf.dev/v1/auth/logout', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ refreshToken: untrackedRefreshToken, allSessions }),
            }),
            targetEnv,
          );
          expect(untrackedLogout.status).toBe(401);
        }

        // Device A logs out its own session family.
        const logoutA = await targetWorker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/logout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: deviceA.refreshToken }),
          }),
          targetEnv,
        );
        expect(logoutA.status).toBe(200);
        expect(((await logoutA.json()) as { revokedCount: number }).revokedCount).toBe(1);

        // Replaying Device A's already-revoked token with allSessions=true MUST fail closed (401)
        // and MUST NOT terminate Device B or Device C!
        const revokedAllLogout = await targetWorker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/logout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: deviceA.refreshToken, allSessions: true }),
          }),
          targetEnv,
        );
        expect(revokedAllLogout.status).toBe(401);

        // Repeated single-session logout with Device A's already-revoked token stays idempotent (revokedCount=0).
        const repeatLogoutA = await targetWorker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/logout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: deviceA.refreshToken }),
          }),
          targetEnv,
        );
        expect(repeatLogoutA.status).toBe(200);
        expect(((await repeatLogoutA.json()) as { revokedCount: number }).revokedCount).toBe(0);

        // Device B is still completely healthy and can rotate its refresh token.
        const refreshB = await targetWorker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/refresh', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: deviceB.refreshToken }),
          }),
          targetEnv,
        );
        expect(refreshB.status).toBe(200);
        const deviceB2 = (await refreshB.json()) as { refreshToken: string };

        // Device B's old (now-rotated) refresh token also MUST NOT be allowed to trigger allSessions=true!
        const rotatedAllLogout = await targetWorker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/logout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: deviceB.refreshToken, allSessions: true }),
          }),
          targetEnv,
        );
        expect(rotatedAllLogout.status).toBe(401);

        // Device B's ACTIVE rotated token with allSessions=true DOES revoke both Device B2 and Device C!
        const activeAllLogout = await targetWorker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/logout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: deviceB2.refreshToken, allSessions: true }),
          }),
          targetEnv,
        );
        expect(activeAllLogout.status).toBe(200);
        expect(((await activeAllLogout.json()) as { revokedCount: number }).revokedCount).toBeGreaterThanOrEqual(2);

        // Device C's refresh token is now revoked.
        const refreshCAfterAll = await targetWorker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/refresh', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: deviceC.refreshToken }),
          }),
          targetEnv,
        );
        expect(refreshCAfterAll.status).toBe(401);
      }

      // MISSED-2: validateCorsOriginEntry rejects credentials, non-root paths, queries, fragments, and backslashes.
      expect(validateCorsOriginEntry('https://app.keyleaf.dev')).toBe('https://app.keyleaf.dev');
      expect(validateCorsOriginEntry('https://app.keyleaf.dev/')).toBe('https://app.keyleaf.dev');
      expect(validateCorsOriginEntry('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173');
      expect(validateCorsOriginEntry('http://localhost:5173/')).toBe('http://localhost:5173');
      expect(validateCorsOriginEntry('https://user:pass@app.keyleaf.dev')).toBeNull();
      expect(validateCorsOriginEntry('https://app.keyleaf.dev/subpath')).toBeNull();
      expect(validateCorsOriginEntry('https://app.keyleaf.dev?x=1')).toBeNull();
      expect(validateCorsOriginEntry('https://app.keyleaf.dev#frag')).toBeNull();
      expect(validateCorsOriginEntry('https://app.keyleaf.dev\\evil')).toBeNull();
      expect(validateCorsOriginEntry('http://app.keyleaf.dev')).toBeNull();
      expect(validateCorsOriginEntry('*')).toBeNull();

      // C-4: Unified stream readers enforce Content-Length early reject, strict overflow, and safe truncation.
      const hugeDeclaredRes = new Response('small', { headers: { 'Content-Length': '999999' } });
      let threwExceeded = false;
      try {
        await readBoundedResponseBytes(hugeDeclaredRes, 128);
      } catch (err) {
        threwExceeded = err instanceof StreamBodyExceededError;
      }
      expect(threwExceeded).toBe(true);
      expect(await readBoundedResponseBytes(new Response(null), 128)).toBeNull();

      const multiByte = new TextEncoder().encode('Tiếng Việt dài hơn giới hạn');
      const truncStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(multiByte);
          controller.close();
        },
      });
      const truncated = await readStreamBytesLimited(truncStream, 5, { truncate: true });
      expect(truncated.byteLength).toBe(5);
      expect(new TextDecoder('utf-8', { fatal: false }).decode(truncated).length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});
