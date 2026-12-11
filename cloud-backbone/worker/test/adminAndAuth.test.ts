import { describe, expect, test } from 'bun:test';
import {
  decodeBase64UrlToBytes,
  hashPasswordPbkdf2,
  verifyPasswordPbkdf2,
} from '../src/auth';
import { createCloudBackboneWorker } from '../src/index';
import { InMemoryR2Bucket } from '../src/r2Audio';
import type { WorkerEnv } from '../src/types';
import { SqliteD1TestDatabase } from './d1Harness';

const FIXED_NOW = 1_796_000_000_000;

function buildValidOggOpus(payloadBytes: number = 64): Uint8Array {
  const bytes = new Uint8Array(28 + 8 + payloadBytes);
  bytes[0] = 0x4f;
  bytes[1] = 0x67;
  bytes[2] = 0x67;
  bytes[3] = 0x53;
  bytes[4] = 0x00;
  bytes[5] = 0x02;
  bytes[26] = 1;
  bytes[27] = 8 + payloadBytes;
  const opus = [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64];
  for (let i = 0; i < opus.length; i += 1) {
    bytes[28 + i] = opus[i]!;
  }
  return bytes;
}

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
    const bucket = new InMemoryR2Bucket();
    let now = FIXED_NOW;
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
      // Static assets passthrough works for non-/v1/* paths
      const assetRes = await worker.fetch(new Request('https://admin.keyleaf.dev/models'), env);
      expect(assetRes.status).toBe(200);
      expect(await assetRes.text()).toBe('STATIC_ASSET:/models');

      // CORS preflight allows PATCH & DELETE for Admin CRUD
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

    const env: WorkerEnv = {
      DB: db,
      R2_AUDIO: emptyBoundBucket,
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
});
