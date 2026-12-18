import { describe, expect, test } from 'bun:test';
import { D1AdminStore } from '../src/d1Storage';
import { InMemoryAdminStore } from './inMemoryStores';
import {
  classifyGeminiHttpError,
  containsSecretKeyPattern,
  decryptProviderKeySecret,
  encryptProviderKeySecret,
  fingerprintProviderKey,
  GeminiKeyPool,
  GeminiKeyPoolRuntime,
  maskProviderKey,
  MAX_TOTAL_POOL_KEYS,
  parseEnvGeminiKeys,
  parseRetryAfterSeconds,
  resolveKeyEncryptionSecret,
  validateKeyLabel,
} from '../src/geminiKeyPool';
import { createCloudBackboneWorker } from '../src/index';
import { CloudApiError, USER_ERROR_MESSAGES, type WorkerEnv } from '../src/types';
import { generateTestEs256PrivateJwkJson, SqliteD1TestDatabase } from './d1Harness';

const BASE_NOW = 1_796_200_000_000;

describe('GeminiKeyPool — AES-256-GCM Vault, Env Pool Parsing & Deduplication', () => {
  test('AES-256-GCM HKDF round-trip produces unique IVs, rejects wrong key or tampering, and never leaks plaintext', async () => {
    const rawSecret = 'AIzaTestSecretVault9876';
    const masterA = 'master-vault-secret-alpha-2026';
    const masterB = 'master-vault-secret-bravo-2026';

    const ct1 = await encryptProviderKeySecret(rawSecret, masterA);
    const ct2 = await encryptProviderKeySecret(rawSecret, masterA);

    expect(ct1.startsWith('v1:')).toBe(true);
    expect(ct2.startsWith('v1:')).toBe(true);
    expect(ct1).not.toBe(ct2); // Fresh random 96-bit IV every encryption
    expect(ct1).not.toContain(rawSecret);
    expect(ct2).not.toContain(rawSecret);

    expect(await decryptProviderKeySecret(ct1, masterA)).toBe(rawSecret);
    expect(await decryptProviderKeySecret(ct2, masterA)).toBe(rawSecret);

    // Wrong master secret MUST fail closed
    await expect(decryptProviderKeySecret(ct1, masterB)).rejects.toThrow();

    // Tampered ciphertext MUST fail GCM authentication tag verification
    const parts = ct1.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]!.slice(0, -2)}AA`;
    await expect(decryptProviderKeySecret(tampered, masterA)).rejects.toThrow();

    // Masking & deterministic SHA-256 fingerprint
    expect(maskProviderKey(rawSecret)).toBe('AIza...9876');
    const fp1 = await fingerprintProviderKey(rawSecret);
    const fp2 = await fingerprintProviderKey(`  ${rawSecret}  `);
    expect(fp1).toHaveLength(64);
    expect(fp1).toBe(fp2);
  });

  test('parses GEMINI_API_KEYS (CSV, newline, JSON array) + legacy GEMINI_API_KEY and deduplicates cleanly', () => {
    expect(
      parseEnvGeminiKeys({
        GEMINI_API_KEYS: 'key-alpha-0001, key-bravo-0002\nkey-charlie-0003',
        GEMINI_API_KEY: 'key-bravo-0002',
      }),
    ).toEqual(['key-alpha-0001', 'key-bravo-0002', 'key-charlie-0003']);

    expect(
      parseEnvGeminiKeys({
        GEMINI_API_KEYS: JSON.stringify(['json-key-1111', 'json-key-2222', 'REPLACE_WITH_LOCAL']),
        GEMINI_API_KEY: 'legacy-key-3333',
      }),
    ).toEqual(['json-key-1111', 'json-key-2222', 'legacy-key-3333']);
  });

  test('fails closed with 503 KEY_VAULT_UNAVAILABLE when writing DB keys without encryption secret', async () => {
    const store = new InMemoryAdminStore({ clock: () => BASE_NOW });
    const pool = new GeminiKeyPool({ store, env: {}, clock: () => BASE_NOW });

    try {
      await pool.addKeys([{ apiKey: 'AIzaTestNoSecret1111', label: 'No Vault' }]);
      throw new Error('Expected KEY_VAULT_UNAVAILABLE');
    } catch (err) {
      expect(err).toBeInstanceOf(CloudApiError);
      expect((err as CloudApiError).status).toBe(503);
      expect((err as CloudApiError).code).toBe('KEY_VAULT_UNAVAILABLE');
    }
  });

  test('dedups by SHA-256 fingerprint across DB, env keys, and bulk payload, and enforces 50-key bulk cap', async () => {
    const store = new InMemoryAdminStore({ clock: () => BASE_NOW });
    const pool = new GeminiKeyPool({
      store,
      env: {
        KEY_ENCRYPTION_SECRET: 'vault-secret-dedup-test',
        GEMINI_API_KEYS: 'AIzaEnvDupKey0001',
      },
      clock: () => BASE_NOW,
    });

    const first = await pool.addKeys([
      { apiKey: 'AIzaDbKeyAlpha0001', label: 'Alpha', weight: 3 },
      { apiKey: 'AIzaDbKeyAlpha0001', label: 'Alpha Dup In Batch' },
      { apiKey: 'AIzaEnvDupKey0001', label: 'Dup Against Env' },
      { apiKey: 'AIzaDbKeyBravo0002', label: 'Bravo', weight: 2 },
    ]);
    expect(first.created).toHaveLength(2);
    expect(first.skippedDuplicates).toBe(2);

    const second = await pool.addKeys([
      { apiKey: 'AIzaDbKeyBravo0002', label: 'Dup Against DB' },
      { apiKey: 'AIzaDbKeyCharlie03', label: 'Charlie' },
    ]);
    expect(second.created).toHaveLength(1);
    expect(second.skippedDuplicates).toBe(1);

    // 51 keys in one request -> 400 KEY_POOL_LIMIT_EXCEEDED
    const tooMany = Array.from({ length: 51 }, (_, i) => ({
      apiKey: `AIzaBulkKeyNumber${String(i).padStart(4, '0')}`,
    }));
    try {
      await pool.addKeys(tooMany);
      throw new Error('Expected KEY_POOL_LIMIT_EXCEEDED');
    } catch (err) {
      expect(err).toBeInstanceOf(CloudApiError);
      expect((err as CloudApiError).status).toBe(400);
      expect((err as CloudApiError).code).toBe('KEY_POOL_LIMIT_EXCEEDED');
    }
  });
});

describe('GeminiKeyPool — Smart, Weighted Round-Robin, Least-Loaded & Automatic Failover', () => {
  test('round_robin distributes proportionally by key weight (3:1 smooth weighted round-robin)', async () => {
    let now = BASE_NOW;
    const store = new InMemoryAdminStore({ clock: () => now });
    const runtime = new GeminiKeyPoolRuntime();
    const env: WorkerEnv = { KEY_ENCRYPTION_SECRET: 'vault-rr-secret-16ch' };
    const pool = new GeminiKeyPool({ store, env, runtime, clock: () => now });

    const { created } = await pool.addKeys([
      { apiKey: 'AIzaWeightedHeavy01', label: 'Heavy', weight: 3 },
      { apiKey: 'AIzaWeightedLight02', label: 'Light', weight: 1 },
    ]);
    await pool.setStrategy('round_robin');

    const counts: Record<string, number> = {};
    for (let i = 0; i < 8; i += 1) {
      now += 100;
      const res = await pool.executeWithRotation(async (key) => {
        counts[key] = (counts[key] ?? 0) + 1;
        return { ok: true, status: 200, value: key };
      });
      expect(res.ok).toBe(true);
    }

    expect(created).toHaveLength(2);
    expect(counts['AIzaWeightedHeavy01']).toBe(6);
    expect(counts['AIzaWeightedLight02']).toBe(2);
  });

  test('least_loaded selects minimum (inFlight + recentRpm) / weight across concurrent & sequential load', async () => {
    let now = BASE_NOW;
    const store = new InMemoryAdminStore({ clock: () => now });
    const runtime = new GeminiKeyPoolRuntime();
    const env: WorkerEnv = { KEY_ENCRYPTION_SECRET: 'vault-ll-secret-16ch' };
    const pool = new GeminiKeyPool({ store, env, runtime, clock: () => now });

    await pool.addKeys([
      { apiKey: 'AIzaLeastKeyW2_0001', label: 'W2', weight: 2 },
      { apiKey: 'AIzaLeastKeyW1_0002', label: 'W1', weight: 1 },
    ]);
    await pool.setStrategy('least_loaded');

    const picked: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      now += 100;
      const res = await pool.executeWithRotation(async (key) => {
        picked.push(key);
        return { ok: true, status: 200, value: key };
      });
      expect(res.ok).toBe(true);
    }

    // Over 6 sequential calls within 60s window, weight 2 gets 4 requests and weight 1 gets 2 requests!
    expect(picked.filter((k) => k === 'AIzaLeastKeyW2_0001')).toHaveLength(4);
    expect(picked.filter((k) => k === 'AIzaLeastKeyW1_0002')).toHaveLength(2);
  });

  test('smart strategy favors faster healthy keys via EWMA latency and spreads overflow cleanly', async () => {
    let now = BASE_NOW;
    const store = new InMemoryAdminStore({ clock: () => now });
    const runtime = new GeminiKeyPoolRuntime();
    const env: WorkerEnv = { KEY_ENCRYPTION_SECRET: 'vault-smart-secret' };
    const pool = new GeminiKeyPool({ store, env, runtime, clock: () => now });

    await pool.addKeys([
      { apiKey: 'AIzaSmartFastKey001', label: 'Fast', weight: 1 },
      { apiKey: 'AIzaSmartSlowKey002', label: 'Slow', weight: 1 },
    ]);
    await pool.setStrategy('smart');

    const picked: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await pool.executeWithRotation(async (key) => {
        picked.push(key);
        // Simulate 100ms for Fast key vs 2500ms for Slow key
        now += key === 'AIzaSmartFastKey001' ? 100 : 2500;
        return { ok: true, status: 200, value: key };
      });
      expect(res.ok).toBe(true);
    }

    // Initial probes measure both keys; subsequent calls strongly favor the 100ms fast key over 2500ms slow key!
    const fastCount = picked.filter((k) => k === 'AIzaSmartFastKey001').length;
    const slowCount = picked.filter((k) => k === 'AIzaSmartSlowKey002').length;
    expect(fastCount).toBeGreaterThan(slowCount);

    // Verify EWMA latency formula: 0.3 * latency + 0.7 * prev
    const snap = await pool.getPoolSnapshot();
    const fastRec = snap.items.find((k) => k.label === 'Fast')!;
    const slowRec = snap.items.find((k) => k.label === 'Slow')!;
    expect(fastRec.ewmaLatencyMs).toBe(100);
    expect(slowRec.ewmaLatencyMs).toBe(2500);
    expect(fastRec.totalRequests).toBe(fastCount);
    expect(snap.summary.avgLatencyMs).toBe(1300);
  });

  test('429 Retry-After clamping + exponential backoff (60s -> 120s -> 300s), 401/403 quarantine, 5xx short backoff, and cooldown recovery', async () => {
    let now = BASE_NOW;
    const store = new InMemoryAdminStore({ clock: () => now });
    const runtime = new GeminiKeyPoolRuntime();
    const env: WorkerEnv = { KEY_ENCRYPTION_SECRET: 'vault-failover-secret' };
    const pool = new GeminiKeyPool({ store, env, runtime, clock: () => now });

    // Unit-check Retry-After clamping 15s..3600s
    expect(parseRetryAfterSeconds('5', now)).toBe(15);
    expect(parseRetryAfterSeconds('90', now)).toBe(90);
    expect(parseRetryAfterSeconds('9999', now)).toBe(3600);
    expect(parseRetryAfterSeconds(new Date(now + 45_000).toUTCString(), now)).toBe(45);

    const { created } = await pool.addKeys([
      { apiKey: 'AIzaFail429Header01', label: 'Key-429-Header' },
      { apiKey: 'AIzaFail401Revoke02', label: 'Key-401-Revoked' },
      { apiKey: 'AIzaFail503Server03', label: 'Key-503-Server' },
      { apiKey: 'AIzaHealthyBackup04', label: 'Key-Healthy' },
    ]);
    await pool.setStrategy('round_robin');

    const k429 = created[0]!;
    const k401 = created[1]!;
    const k503 = created[2]!;
    const kHealthy = created[3]!;

    // 1. Trigger 429 (Retry-After: 90), 401 (quarantine), and 503 (15s backoff) -> caps at 3 attempts per call!
    let call1Attempts = 0;
    try {
      await pool.executeWithRotation(async (key) => {
        call1Attempts += 1;
        if (key === 'AIzaFail429Header01') {
          return { ok: false, status: 429, retryAfterHeader: '90' };
        }
        if (key === 'AIzaFail401Revoke02') {
          return { ok: false, status: 401 };
        }
        return { ok: false, status: 503 };
      });
      throw new Error('Expected failure after 3 capped attempts');
    } catch (err) {
      expect(err).toBeInstanceOf(CloudApiError);
      expect((err as CloudApiError).status).toBe(502);
    }
    expect(call1Attempts).toBe(3); // Capped at min(3, eligibleCount=4)

    let snap = await pool.getPoolSnapshot();
    const rec429 = snap.items.find((k) => k.id === k429.id)!;
    const rec401 = snap.items.find((k) => k.id === k401.id)!;
    const rec503 = snap.items.find((k) => k.id === k503.id)!;
    expect(rec429.status).toBe('cooldown');
    expect(rec429.cooldownUntil).toBe(now + 90_000);
    expect(rec429.consecutiveErrors).toBe(1);
    expect(rec429.totalErrors).toBe(1);
    expect(rec401.status).toBe('invalid');
    expect(rec401.cooldownUntil).toBeNull();
    expect(rec503.status).toBe('cooldown');
    expect(rec503.cooldownUntil).toBe(now + 15_000); // 15s * 2^0

    // 2. Next request routes IMMEDIATELY to the 4th healthy key!
    const okRes = await pool.executeWithRotation(async (key) => {
      now += 200;
      return { ok: true, status: 200, value: key };
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.value).toBe('AIzaHealthyBackup04');
      expect(okRes.keyId).toBe(kHealthy.id);
    }

    // 3. Advance clock 16s: k503 recovers from 15s cooldown; next 502 escalates to 30s cooldown (15s * 2^1)!
    now += 16_000;
    for (let i = 0; i < 3; i += 1) {
      await pool.executeWithRotation(async (key) => {
        if (key === 'AIzaFail503Server03') {
          return { ok: false, status: 502 };
        }
        return { ok: true, status: 200, value: key };
      });
      const checkSnap = await pool.getPoolSnapshot();
      if (checkSnap.items.find((k) => k.id === k503.id)!.consecutiveErrors === 2) {
        break;
      }
    }
    snap = await pool.getPoolSnapshot();
    const rec503Second = snap.items.find((k) => k.id === k503.id)!;
    expect(rec503Second.consecutiveErrors).toBe(2);
    expect(rec503Second.cooldownUntil).toBe(now + 30_000); // 15s * 2^(2-1)

    // 4. Dedicated 429 backoff without Retry-After: escalates 60s -> 120s -> 300s and fails over to backup key each time!
    const backoffStore = new InMemoryAdminStore({ clock: () => now });
    const backoffPool = new GeminiKeyPool({
      store: backoffStore,
      env: { KEY_ENCRYPTION_SECRET: 'vault-429-backoff-secret' },
      clock: () => now,
    });
    const { created: backoffKeys } = await backoffPool.addKeys([
      { apiKey: 'AIzaBackoff429Key01', label: 'Flaky-429' },
      { apiKey: 'AIzaBackoffGoodKey2', label: 'Good-Backup' },
    ]);
    await backoffPool.setStrategy('round_robin');
    const flakyId = backoffKeys[0]!.id;

    for (const expectedCooldownMs of [60_000, 120_000, 300_000] as const) {
      let hitFlaky = false;
      for (let step = 0; step < 2; step += 1) {
        const res = await backoffPool.executeWithRotation(async (key) => {
          if (key === 'AIzaBackoff429Key01') {
            hitFlaky = true;
            return { ok: false, status: 429 }; // No Retry-After -> exponential backoff
          }
          return { ok: true, status: 200, value: key };
        });
        expect(res.ok).toBe(true);
        if (hitFlaky) break;
      }
      expect(hitFlaky).toBe(true);
      const bSnap = await backoffPool.getPoolSnapshot();
      const flakyRec = bSnap.items.find((k) => k.id === flakyId)!;
      expect(flakyRec.status).toBe('cooldown');
      expect(flakyRec.cooldownUntil).toBe(now + expectedCooldownMs);
      now += expectedCooldownMs + 1000; // Advance past cooldown so next iteration tests escalation
    }

    // 5. Quarantined invalid key stays invalid even after time passes, until admin calls resetHealth: true!
    snap = await pool.getPoolSnapshot();
    expect(snap.items.find((k) => k.id === k401.id)!.status).toBe('invalid');
    const reset = await pool.updateKey(k401.id, { resetHealth: true });
    expect(reset.after.status).toBe('healthy');
    expect(reset.after.consecutiveErrors).toBe(0);
    expect(reset.after.lastErrorCode).toBeNull();

    // 6. When ALL keys hit 429, next call throws 503 KEY_POOL_EXHAUSTED with Retry-After!
    const exhaustedPool = new GeminiKeyPool({
      store: new InMemoryAdminStore({ clock: () => now }),
      env: { GEMINI_API_KEYS: 'AIzaOnlyExhausted01' },
      clock: () => now,
    });
    try {
      await exhaustedPool.executeWithRotation(async () => ({
        ok: false,
        status: 429,
        retryAfterHeader: '60',
      }));
      throw new Error('Expected KEY_POOL_EXHAUSTED');
    } catch (err) {
      expect(err).toBeInstanceOf(CloudApiError);
      expect((err as CloudApiError).status).toBe(503);
      expect((err as CloudApiError).code).toBe('KEY_POOL_EXHAUSTED');
      expect((err as CloudApiError).retryAfterSeconds).toBe(60);
    }
  });
});

describe('D1 Persistence & Locked /v1/admin/providers/gemini/* HTTP Routes, RBAC, Audit & Lexicon', () => {
  test('full D1 Admin API lifecycle, RBAC, env read-only guards, live key probe, overview alert clearance, CORS safety, and zero secret leaks', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwkJson = await generateTestEs256PrivateJwkJson('keypool-e2e-kid');
    let now = BASE_NOW;
    const logLines: string[] = [];
    const pendingBg: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pendingBg.push(p); } };

    const rawDbKey1 = 'AIzaPoolLiveKeyOne1111';
    const rawDbKey2 = 'AIzaPoolLiveKeyTwo2222';
    const rawEnvKey = 'AIzaPoolEnvReadOnly3333';

    let probeBehavior: 'ok' | '401' | '429' = 'ok';
    const worker = createCloudBackboneWorker({
      clock: () => {
        now += 50;
        return now;
      },
      logSink: (line) => logLines.push(line),
      fetchFn: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        const key = hdrs['x-goog-api-key'] ?? '';
        if (probeBehavior === '401') {
          return new Response('invalid key', { status: 401 });
        }
        if (probeBehavior === '429') {
          return new Response('quota exceeded', { status: 429, headers: { 'Retry-After': '45' } });
        }
        return new Response(
          JSON.stringify({
            models: [{ name: 'models/gemini-flash-lite-latest' }],
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        verbatimTranscript: `ok:${key.slice(-4)}`,
                        mutations: [],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    // Start with ZERO env Gemini keys to test "Provider secret missing" alert clearing when DB key is added!
    const baseEnvNoGemini: WorkerEnv = {
      DB: db,
      ENVIRONMENT: 'live',
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'AdminPoolPassword!2026',
      ALLOWED_ORIGINS: 'https://keyleaf-cloud-backbone-live.chouwzi.workers.dev,https://app.keyleaf.dev',
    };

    try {
      // Login admin + register regular user
      const adminLogin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'https://keyleaf-cloud-backbone-live.chouwzi.workers.dev',
            },
            body: JSON.stringify({
              email: 'admin@keyleaf.dev',
              password: 'AdminPoolPassword!2026',
            }),
          }),
          baseEnvNoGemini,
          ctx,
        )
      ).json()) as { accessToken: string };
      const adminToken = adminLogin.accessToken;

      const userReg = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: 'student-pool@keyleaf.dev',
              password: 'StudentPoolPassword!2026',
            }),
          }),
          baseEnvNoGemini,
          ctx,
        )
      ).json()) as { accessToken: string };
      const userToken = userReg.accessToken;

      // 1. RBAC: unauthenticated -> 401; non-admin user -> 403 ADMIN_FORBIDDEN
      for (const req of [
        new Request('https://api.keyleaf.dev/v1/admin/providers/gemini/keys'),
        new Request('https://api.keyleaf.dev/v1/admin/providers/gemini/strategy', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ strategy: 'round_robin' }),
        }),
      ]) {
        expect((await worker.fetch(req, baseEnvNoGemini, ctx)).status).toBe(401);
        const userAttempt = new Request(req.url, {
          method: req.method,
          headers: {
            Authorization: `Bearer ${userToken}`,
            ...(req.method === 'PATCH' ? { 'Content-Type': 'application/json' } : {}),
          },
          body: req.method === 'PATCH' ? JSON.stringify({ strategy: 'round_robin' }) : undefined,
        });
        expect((await worker.fetch(userAttempt, baseEnvNoGemini, ctx)).status).toBe(403);
      }

      // 2. With 0 keys configured, overview reports "Provider secret missing for Google Gemini"
      const overviewBefore = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/overview?range=7d', {
            headers: { Authorization: `Bearer ${adminToken}` },
          }),
          baseEnvNoGemini,
          ctx,
        )
      ).json()) as { recentAlerts: Array<{ id: string; title: string }> };
      expect(
        overviewBefore.recentAlerts.some((a) =>
          a.title.includes('Provider secret missing for Google Gemini'),
        ),
      ).toBe(true);

      // 3. POST single + bulk keys (persisted AES-256-GCM encrypted in D1, zero plaintext in DB or HTTP response!)
      const postSingleRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/providers/gemini/keys', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ apiKey: rawDbKey1, label: 'Primary Key', weight: 4 }),
        }),
        baseEnvNoGemini,
        ctx,
      );
      expect(postSingleRes.status).toBe(201);
      const postSingleText = await postSingleRes.text();
      expect(postSingleText).not.toContain(rawDbKey1);
      expect(postSingleText).not.toContain('encryptedSecret');
      const postSingle = JSON.parse(postSingleText) as {
        created: Array<{ id: string; maskedHint: string; weight: number; source: string; status: string }>;
        skippedDuplicates: number;
      };
      expect(postSingle.created).toHaveLength(1);
      expect(postSingle.skippedDuplicates).toBe(0);
      expect(postSingle.created[0]?.maskedHint).toBe('AIza...1111');
      expect(postSingle.created[0]?.weight).toBe(4);
      expect(postSingle.created[0]?.source).toBe('db');
      const dbKey1Id = postSingle.created[0]!.id;

      // Verify SQLite row stores ONLY v1:... ciphertext and NEVER raw plaintext!
      const rawRow = await db
        .prepare(`SELECT * FROM provider_api_keys WHERE id = ?`)
        .bind(dbKey1Id)
        .first<Record<string, unknown>>();
      expect(String(rawRow?.['encrypted_secret'])).toMatch(/^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
      expect(JSON.stringify(rawRow)).not.toContain(rawDbKey1);

      // Bulk import with 1 duplicate + 1 new key
      const postBulkRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/providers/gemini/keys', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            keys: [
              { apiKey: rawDbKey1, label: 'Duplicate' },
              { apiKey: rawDbKey2, label: 'Secondary Key', weight: 2 },
            ],
          }),
        }),
        baseEnvNoGemini,
        ctx,
      );
      expect(postBulkRes.status).toBe(201);
      const postBulk = (await postBulkRes.json()) as {
        created: Array<{ id: string; maskedHint: string }>;
        skippedDuplicates: number;
      };
      expect(postBulk.created).toHaveLength(1);
      expect(postBulk.skippedDuplicates).toBe(1);
      const dbKey2Id = postBulk.created[0]!.id;

      // 4. Overview alert "Provider secret missing for Google Gemini" CLEARS once DB key is added!
      const overviewAfter = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/admin/overview?range=7d', {
            headers: { Authorization: `Bearer ${adminToken}` },
          }),
          baseEnvNoGemini,
          ctx,
        )
      ).json()) as {
        recentAlerts: Array<{ id: string; title: string }>;
        activeDefaults: {
          providerStatus: Array<{
            id: string;
            secretConfigured: boolean;
            keyCount?: number;
            healthyKeyCount?: number;
            strategy?: string;
          }>;
        };
      };
      expect(
        overviewAfter.recentAlerts.some((a) =>
          a.title.includes('Provider secret missing for Google Gemini'),
        ),
      ).toBe(false);
      const geminiOverviewStatus = overviewAfter.activeDefaults.providerStatus.find(
        (p) => p.id === 'gemini',
      );
      expect(geminiOverviewStatus?.secretConfigured).toBe(true);
      expect(geminiOverviewStatus?.keyCount).toBe(2);
      expect(geminiOverviewStatus?.healthyKeyCount).toBe(2);
      expect(geminiOverviewStatus?.strategy).toBe('smart');

      // 5. PATCH /v1/admin/providers/gemini/strategy persists in D1 AND does NOT break live Origin CORS!
      const strategyRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/providers/gemini/strategy', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
            Origin: 'https://keyleaf-cloud-backbone-live.chouwzi.workers.dev',
          },
          body: JSON.stringify({ strategy: 'least_loaded' }),
        }),
        baseEnvNoGemini,
        ctx,
      );
      expect(strategyRes.status).toBe(200);
      expect((await strategyRes.json()) as { strategy: string }).toEqual({
        strategy: 'least_loaded',
      });

      // Subsequent request with live Origin STILL succeeds (CORS regression check!)
      const sysCfgRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/system/config', {
          headers: {
            Authorization: `Bearer ${adminToken}`,
            Origin: 'https://keyleaf-cloud-backbone-live.chouwzi.workers.dev',
          },
        }),
        baseEnvNoGemini,
        ctx,
      );
      expect(sysCfgRes.status).toBe(200);
      const sysCfg = (await sysCfgRes.json()) as {
        providers: Array<{
          id: string;
          keyCount?: number;
          healthyKeyCount?: number;
          strategy?: string;
          secretConfigured: boolean;
        }>;
      };
      const geminiCfg = sysCfg.providers.find((p) => p.id === 'gemini');
      expect(geminiCfg?.secretConfigured).toBe(true);
      expect(geminiCfg?.keyCount).toBe(2);
      expect(geminiCfg?.healthyKeyCount).toBe(2);
      expect(geminiCfg?.strategy).toBe('least_loaded');

      // Invalid strategy -> 400 CONFIG_INVALID
      const badStrategyRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/providers/gemini/strategy', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ strategy: 'random_invalid' }),
        }),
        baseEnvNoGemini,
        ctx,
      );
      expect(badStrategyRes.status).toBe(400);

      // 6. Live key probe (`POST /v1/admin/providers/gemini/keys/:keyId/test`) — OK, 401, and 429
      probeBehavior = 'ok';
      const testOkRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/providers/gemini/keys/${dbKey1Id}/test`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        baseEnvNoGemini,
        ctx,
      );
      expect(testOkRes.status).toBe(200);
      const testOkBody = (await testOkRes.json()) as {
        keyId: string;
        ok: boolean;
        status: string;
        latencyMs: number;
        checkedAt: number;
        summary: string;
      };
      expect(testOkBody.keyId).toBe(dbKey1Id);
      expect(testOkBody.ok).toBe(true);
      expect(testOkBody.status).toBe('healthy');
      expect(testOkBody.latencyMs).toBeGreaterThanOrEqual(0);
      expect(testOkBody.summary).not.toContain(rawDbKey1);

      probeBehavior = '401';
      const test401Res = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/providers/gemini/keys/${dbKey2Id}/test`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        baseEnvNoGemini,
        ctx,
      );
      expect(test401Res.status).toBe(200);
      const test401Body = (await test401Res.json()) as { ok: boolean; status: string; summary: string };
      expect(test401Body.ok).toBe(false);
      expect(test401Body.status).toBe('invalid');

      // 7. PATCH DB key (update label/weight/enabled + resetHealth)
      const patchDbRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/providers/gemini/keys/${dbKey2Id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ label: 'Recovered Secondary', weight: 7, resetHealth: true }),
        }),
        baseEnvNoGemini,
        ctx,
      );
      expect(patchDbRes.status).toBe(200);
      const patchDbBody = (await patchDbRes.json()) as {
        key: { id: string; label: string; weight: number; status: string; consecutiveErrors: number };
      };
      expect(patchDbBody.key.label).toBe('Recovered Secondary');
      expect(patchDbBody.key.weight).toBe(7);
      expect(patchDbBody.key.status).toBe('healthy');
      expect(patchDbBody.key.consecutiveErrors).toBe(0);

      // 8. Env-provisioned read-only key behavior (`GEMINI_API_KEYS` surfaced as `source: 'env'`)
      const envWithReadOnlyKey: WorkerEnv = {
        ...baseEnvNoGemini,
        GEMINI_API_KEYS: rawEnvKey,
      };
      const listWithEnvRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/providers/gemini/keys', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        envWithReadOnlyKey,
        ctx,
      );
      expect(listWithEnvRes.status).toBe(200);
      const listWithEnvText = await listWithEnvRes.text();
      expect(listWithEnvText).not.toContain(rawDbKey1);
      expect(listWithEnvText).not.toContain(rawDbKey2);
      expect(listWithEnvText).not.toContain(rawEnvKey);
      const listWithEnv = JSON.parse(listWithEnvText) as {
        strategy: string;
        summary: { total: number; active: number; healthy: number };
        items: Array<{ id: string; source: string; maskedHint: string; rpmWindowCount: number }>;
      };
      expect(listWithEnv.strategy).toBe('least_loaded');
      expect(listWithEnv.summary.total).toBe(3);
      const envKeyItem = listWithEnv.items.find((k) => k.source === 'env')!;
      expect(envKeyItem).toBeDefined();
      expect(envKeyItem.id).toMatch(/^env-[0-9a-f]{8}$/);
      expect(envKeyItem.maskedHint).toBe('AIza...3333');

      // Editing label/weight/enabled on source === 'env' -> 400 KEY_READ_ONLY
      const patchEnvBlocked = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/providers/gemini/keys/${envKeyItem.id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ weight: 5 }),
        }),
        envWithReadOnlyKey,
        ctx,
      );
      expect(patchEnvBlocked.status).toBe(400);
      expect(((await patchEnvBlocked.json()) as { error: { code: string } }).error.code).toBe(
        'KEY_READ_ONLY',
      );

      // Deleting source === 'env' -> 400 KEY_READ_ONLY
      const delEnvBlocked = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/providers/gemini/keys/${envKeyItem.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        envWithReadOnlyKey,
        ctx,
      );
      expect(delEnvBlocked.status).toBe(400);

      // Probe env key with 429 -> cooldown, then resetHealth: true IS allowed on source === 'env'!
      probeBehavior = '429';
      const probeEnvRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/providers/gemini/keys/${envKeyItem.id}/test`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        envWithReadOnlyKey,
        ctx,
      );
      expect(((await probeEnvRes.json()) as { status: string }).status).toBe('cooldown');

      const resetEnvRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/providers/gemini/keys/${envKeyItem.id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ resetHealth: true }),
        }),
        envWithReadOnlyKey,
        ctx,
      );
      expect(resetEnvRes.status).toBe(200);
      expect(((await resetEnvRes.json()) as { key: { status: string } }).key.status).toBe('healthy');

      // 9. DELETE DB key -> 200 { deleted: true, id }
      const delDbRes = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/providers/gemini/keys/${dbKey2Id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        baseEnvNoGemini,
        ctx,
      );
      expect(delDbRes.status).toBe(200);
      expect((await delDbRes.json()) as { deleted: boolean; id: string }).toEqual({
        deleted: true,
        id: dbKey2Id,
      });

      // Verify D1 persistence directly via fresh D1AdminStore instance
      await Promise.all(pendingBg.splice(0));
      const freshStore = new D1AdminStore(db, { env: baseEnvNoGemini, clock: () => now });
      const persistedKeys = await freshStore.listProviderKeys('gemini');
      expect(persistedKeys).toHaveLength(1);
      expect(persistedKeys[0]?.id).toBe(dbKey1Id);
      expect(persistedKeys[0]?.totalRequests).toBe(1);

      // 10. 5W Audit Logs & Structured Logs contain ZERO raw provider keys!
      const auditRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/audit-logs?pageSize=50', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        baseEnvNoGemini,
        ctx,
      );
      const auditText = await auditRes.text();
      expect(auditText).toContain('provider_key.create');
      expect(auditText).toContain('provider_key.update');
      expect(auditText).toContain('provider_key.test');
      expect(auditText).toContain('provider_key.delete');
      expect(auditText).toContain('provider_key.update_strategy');

      const combinedLogsAndAudit = `${auditText}\n${logLines.join('\n')}`;
      expect(combinedLogsAndAudit).not.toContain(rawDbKey1);
      expect(combinedLogsAndAudit).not.toContain(rawDbKey2);
      expect(combinedLogsAndAudit).not.toContain(rawEnvKey);

      // 11. UX Lexicon gate on all new USER_ERROR_MESSAGES and probe summaries!
      const lexiconUrl = new URL('../../../contracts/lexicon/ux-rules.json', import.meta.url);
      const lexicon = (await Bun.file(lexiconUrl).json()) as {
        bannedJargon: Array<{ term: string; source: string; flags: string }>;
        bannedEmoji: { source: string; flags: string };
      };
      const emojiRegex = new RegExp(lexicon.bannedEmoji.source, lexicon.bannedEmoji.flags);
      const jargonRules = lexicon.bannedJargon.map((r) => ({
        term: r.term,
        regex: new RegExp(r.source, r.flags),
      }));

      const stringsToCheck = [
        ...Object.values(USER_ERROR_MESSAGES),
        testOkBody.summary,
        test401Body.summary,
      ];
      for (const msg of stringsToCheck) {
        expect(emojiRegex.test(msg)).toBe(false);
        for (const rule of jargonRules) {
          if (rule.regex.test(msg)) {
            throw new Error(`Banned jargon "${rule.term}" leaked in: ${msg}`);
          }
        }
      }
    } finally {
      db.close();
    }
  });
});

describe('GeminiKeyPool — Security Hardening Regressions (HIGH-01..04, MEDIUM-01..03, LOW-03)', () => {
  test('HIGH-01: rejects secret-shaped labels and raw key echoes in validateKeyLabel, addKeys, and updateKey', async () => {
    expect(containsSecretKeyPattern('AIzaSyRealProdKey1234567890')).toBe(true);
    expect(containsSecretKeyPattern('sk-proj-1234567890abcdef1234')).toBe(true);
    expect(containsSecretKeyPattern('Primary Studio Pool')).toBe(false);
    expect(() => validateKeyLabel('Backup AIzaSyRealProdKey1234567890')).toThrow(CloudApiError);

    const store = new InMemoryAdminStore({ clock: () => BASE_NOW });
    const pool = new GeminiKeyPool({
      store,
      env: { KEY_ENCRYPTION_SECRET: 'vault-label-guard-secret-2026' },
      clock: () => BASE_NOW,
    });

    // Reject secret-looking label on addKeys
    await expect(
      pool.addKeys([{ apiKey: 'AIzaValidKeyOne12345678', label: 'AIzaLeakedKeyTwo12345678' }]),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_REQUEST' });

    // Reject non-AIza raw key echoed into label on addKeys
    await expect(
      pool.addKeys([{ apiKey: 'custom-raw-secret-99887766', label: 'custom-raw-secret-99887766' }]),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_REQUEST' });

    // Create cleanly then reject secret-shaped or raw-key-matching label on PATCH updateKey
    const { created } = await pool.addKeys([
      { apiKey: 'custom-raw-secret-99887766', label: 'Safe Label' },
    ]);
    await expect(
      pool.updateKey(created[0]!.id, { label: 'AIzaLeakedSecret12345678' }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_REQUEST' });
    await expect(
      pool.updateKey(created[0]!.id, { label: 'custom-raw-secret-99887766' }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_REQUEST' });
  });

  test('HIGH-02: classifies Gemini HTTP 400 API_KEY_INVALID / API_KEY_*_BLOCKED to 401/403, fails over, and never resurrects invalid keys on non-auth 4xx', async () => {
    const invalidRes = new Response(
      JSON.stringify({
        error: {
          code: 400,
          message: 'API key not valid. Please pass a valid API key.',
          status: 'INVALID_ARGUMENT',
          details: [{ reason: 'API_KEY_INVALID' }],
        },
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
    expect((await classifyGeminiHttpError(invalidRes)).status).toBe(401);

    const blockedRes = new Response(
      JSON.stringify({
        error: {
          code: 400,
          message: 'Requests to this API are blocked.',
          details: [{ reason: 'API_KEY_SERVICE_BLOCKED' }],
        },
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
    expect((await classifyGeminiHttpError(blockedRes)).status).toBe(403);

    // Non-auth bad-prompt HTTP 400 stays 400 even with oversized payload (> 8 KiB)
    const promptBadRes = new Response(
      JSON.stringify({
        error: { code: 400, message: 'Invalid JSON payload received', padding: 'x'.repeat(12_000) },
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
    expect((await classifyGeminiHttpError(promptBadRes)).status).toBe(400);

    // End-to-end probeKeyById with HTTP 400 API_KEY_INVALID quarantines key as invalid,
    // and subsequent non-auth HTTP 404 probe NEVER resurrects it back to healthy!
    let now = BASE_NOW;
    let probeStep = 0;
    let capturedSignal: AbortSignal | undefined;
    const store = new InMemoryAdminStore({ clock: () => now });
    const pool = new GeminiKeyPool({
      store,
      env: { KEY_ENCRYPTION_SECRET: 'vault-http400-guard-2026' },
      clock: () => now,
      fetchFn: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        probeStep += 1;
        if (probeStep === 1) {
          return new Response(
            JSON.stringify({
              error: {
                code: 400,
                message: 'API key not valid.',
                details: [{ reason: 'API_KEY_INVALID' }],
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('model not found', { status: 404 });
      }) as typeof fetch,
    });

    const { created } = await pool.addKeys([{ apiKey: 'AIzaBadKey400Test0001', label: 'Bad400' }]);
    const keyId = created[0]!.id;

    const firstProbe = await pool.probeKeyById(keyId);
    expect(firstProbe.ok).toBe(false);
    expect(firstProbe.status).toBe('invalid');
    expect(capturedSignal).toBeDefined();

    now += 1000;
    const secondProbe = await pool.probeKeyById(keyId);
    expect(secondProbe.ok).toBe(false);
    expect(secondProbe.status).toBe('invalid');
    const snap = await pool.getPoolSnapshot();
    expect(snap.items[0]?.status).toBe('invalid');
  });

  test('HIGH-04: cross-isolate resetHealth is not clobbered by stale runtime overlay or out-of-order D1 stats write, and disabled+invalid stays aligned', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    try {
      let now = BASE_NOW;
      const env: WorkerEnv = { KEY_ENCRYPTION_SECRET: 'vault-cross-isolate-secret-2026' };
      const store = new D1AdminStore(db, { env, clock: () => now });
      const runtimeA = new GeminiKeyPoolRuntime();
      const runtimeB = new GeminiKeyPoolRuntime();
      const poolA = new GeminiKeyPool({ store, env, runtime: runtimeA, clock: () => now });
      const poolB = new GeminiKeyPool({ store, env, runtime: runtimeB, clock: () => now });

      const { created } = await poolA.addKeys([{ apiKey: 'AIzaIsolateKeyTest01', label: 'Iso1' }]);
      const keyId = created[0]!.id;

      // Isolate A records 2 consecutive 429 failures at T1
      now += 1000;
      await poolA.executeWithRotation(async () => ({ ok: false, status: 429 }), { throwOnFailure: false });
      now += 61_000;
      await poolA.executeWithRotation(async () => ({ ok: false, status: 429 }), { throwOnFailure: false });
      expect((await store.getProviderKey(keyId))?.consecutiveErrors).toBe(2);

      // Admin resets health via Isolate B at T2
      const tBeforeReset = now;
      now += 10_000;
      const tReset = now;
      await poolB.updateKey(keyId, { resetHealth: true });
      expect((await store.getProviderKey(keyId))?.consecutiveErrors).toBe(0);

      // Delayed out-of-order D1 stats write from T1 < T2 must NOT overwrite health state, while keeping counters atomic!
      await store.updateProviderKeyStats(keyId, {
        status: 'cooldown',
        cooldownUntil: tBeforeReset + 300_000,
        consecutiveErrors: 3,
        lastErrorCode: 'HTTP_429',
        requestsDelta: 0,
        errorsDelta: 1,
        updatedAt: tBeforeReset,
      });
      const afterStaleWrite = (await store.getProviderKey(keyId))!;
      expect(afterStaleWrite.status).toBe('healthy');
      expect(afterStaleWrite.consecutiveErrors).toBe(0);
      expect(afterStaleWrite.updatedAt).toBe(tReset);
      expect(afterStaleWrite.totalErrors).toBe(3);

      // Next single error on Isolate A at T3 > T2 uses reconciled consecutiveErrors=0 -> increments to 1 (NOT stale 3!)
      now += 5_000;
      await poolA.executeWithRotation(async () => ({ ok: false, status: 429 }), { throwOnFailure: false });
      expect((await store.getProviderKey(keyId))?.consecutiveErrors).toBe(1);

      // Probing a disabled key that returns 401 keeps status='invalid' consistently in D1 & snapshot
      now += 5_000;
      await poolB.updateKey(keyId, { enabled: false });
      const poolProbe = new GeminiKeyPool({
        store,
        env,
        runtime: runtimeB,
        clock: () => now,
        fetchFn: (async () => new Response('unauthorized', { status: 401 })) as typeof fetch,
      });
      const disabledProbe = await poolProbe.probeKeyById(keyId);
      expect(disabledProbe.status).toBe('invalid');
      expect((await store.getProviderKey(keyId))?.status).toBe('invalid');
      expect((await poolProbe.getPoolSnapshot()).items[0]?.status).toBe('invalid');
    } finally {
      db.close();
    }
  });

  test('MEDIUM-01: single-flight half-open gate allows only one concurrent probe during 5xx cooldown', async () => {
    let now = BASE_NOW;
    const store = new InMemoryAdminStore({ clock: () => now });
    const runtime = new GeminiKeyPoolRuntime();
    const pool = new GeminiKeyPool({
      store,
      env: { KEY_ENCRYPTION_SECRET: 'vault-halfopen-gate-secret-2026' },
      runtime,
      clock: () => now,
    });

    await pool.addKeys([{ apiKey: 'AIzaHalfOpenKeyTest01', label: 'Single' }]);

    // Put sole key into transient 503 cooldown
    await pool.executeWithRotation(async () => ({ ok: false, status: 503 }), { throwOnFailure: false });

    // Launch two concurrent requests while key is in 5xx cooldown: only 1 probe may execute!
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let executorCalls = 0;

    now += 1_000;
    const p1 = pool.executeWithRotation(
      async () => {
        executorCalls += 1;
        await firstGate;
        return { ok: false, status: 503 };
      },
      { throwOnFailure: false },
    );
    const p2 = pool.executeWithRotation(
      async () => {
        executorCalls += 1;
        return { ok: true, status: 200, value: 'unexpected' };
      },
      { throwOnFailure: false },
    );

    const res2 = await p2;
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.exhausted).toBe(true);
      expect(res2.attempts).toBe(0);
    }

    releaseFirst();
    const res1 = await p1;
    expect(res1.ok).toBe(false);
    expect(executorCalls).toBe(1);
  });

  test('MEDIUM-03 & LOW-03: enforces MAX_TOTAL_POOL_KEYS cap atomically and minimum 16-char encryption master secret', async () => {
    expect(resolveKeyEncryptionSecret({ KEY_ENCRYPTION_SECRET: 'too-short-15chr' })).toBeNull();
    expect(
      resolveKeyEncryptionSecret({
        KEY_ENCRYPTION_SECRET: 'short',
        AUTH_JWT_PRIVATE_JWK: 'valid-long-fallback-secret-string-1234',
      }),
    ).toBeNull();
    expect(resolveKeyEncryptionSecret({ KEY_ENCRYPTION_SECRET: 'valid-16-char-ok' })).toBe(
      'valid-16-char-ok',
    );

    const store = new InMemoryAdminStore({ clock: () => BASE_NOW });
    const pool = new GeminiKeyPool({
      store,
      env: { KEY_ENCRYPTION_SECRET: 'vault-total-cap-secret-2026' },
      clock: () => BASE_NOW,
    });

    // Seed 200 keys in 4 batches of 50
    for (let batch = 0; batch < 4; batch += 1) {
      const items = Array.from({ length: 50 }, (_, i) => ({
        apiKey: `AIzaCapKeyB${batch}I${String(i).padStart(2, '0')}xxxxxxxx`,
        label: `Cap ${batch}-${i}`,
      }));
      const res = await pool.addKeys(items);
      expect(res.created).toHaveLength(50);
    }
    expect((await pool.getPoolSnapshot()).summary.total).toBe(MAX_TOTAL_POOL_KEYS);

    // 201st unique key must fail closed with 400 KEY_POOL_LIMIT_EXCEEDED without partial writes
    await expect(
      pool.addKeys([{ apiKey: 'AIzaCapKeyOverflow201xxxx', label: 'Overflow' }]),
    ).rejects.toMatchObject({ status: 400, code: 'KEY_POOL_LIMIT_EXCEEDED' });
    expect((await pool.getPoolSnapshot()).summary.total).toBe(MAX_TOTAL_POOL_KEYS);
  });

  test('AQ. key probe supports both AI Studio and Vertex AI Express Mode fallback, prevents workerd Illegal invocation, and blocks AQ. label leaks', async () => {
    expect(containsSecretKeyPattern('AQ.Ab8RN6VertexExpressSecretKey1234')).toBe(true);
    expect(() => validateKeyLabel('Primary AQ.Ab8RN6VertexExpressSecretKey1234')).toThrow(
      CloudApiError,
    );

    const observedCalls: Array<{ url: string; method: string; key: string }> = [];
    // Simulate Cloudflare workerd strict `this` check on `fetch`
    const strictFetch = function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation');
      }
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const key = new Headers(init?.headers).get('x-goog-api-key') ?? '';
      observedCalls.push({ url, method, key });

      // Vertex Express key rejected on AI Studio -> must fall back to aiplatform.googleapis.com
      if (key === 'AQ.Ab8RN6VertexExpressSecretKey1234' && url.includes('generativelanguage.googleapis.com')) {
        return Promise.resolve(new Response('forbidden', { status: 403 }));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'OK' }] } }],
            usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1, totalTokenCount: 5 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    } as typeof fetch;

    const store = new InMemoryAdminStore({ clock: () => BASE_NOW });
    const pool = new GeminiKeyPool({
      store,
      env: { KEY_ENCRYPTION_SECRET: 'vault-vertex-probe-secret-2026' },
      clock: () => BASE_NOW,
      fetchFn: strictFetch,
    });

    const { created } = await pool.addKeys([
      { apiKey: 'AQ.Ab8RN6VertexExpressSecretKey1234', label: 'Vertex Primary' },
      { apiKey: 'AQ.Ab8RN6AiStudioSecretKey5678', label: 'Studio AQ' },
    ]);

    // 1. Vertex AQ. key probes AI Studio (403) -> falls back to Vertex POST generateContent (200)
    const vertexProbe = await pool.probeKeyById(created[0]!.id);
    expect(vertexProbe.ok).toBe(true);
    expect(vertexProbe.status).toBe('healthy');
    expect(observedCalls).toHaveLength(2);
    expect(observedCalls[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1');
    expect(observedCalls[1]?.method).toBe('POST');
    expect(observedCalls[1]?.url).toBe(
      'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.1-flash-lite:generateContent',
    );

    // 2. Subsequent probe for cached Vertex key goes directly to aiplatform.googleapis.com in 1 call
    const secondVertexProbe = await pool.probeKeyById(created[0]!.id);
    expect(secondVertexProbe.ok).toBe(true);
    expect(observedCalls).toHaveLength(3);
    expect(observedCalls[2]?.url).toBe(
      'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.1-flash-lite:generateContent',
    );

    // 3. AI Studio AQ. key succeeds directly on generativelanguage.googleapis.com in 1 call
    const studioProbe = await pool.probeKeyById(created[1]!.id);
    expect(studioProbe.ok).toBe(true);
    expect(studioProbe.status).toBe('healthy');
    expect(observedCalls).toHaveLength(4);
    expect(observedCalls[3]?.method).toBe('GET');
    expect(observedCalls[3]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1');

    // 4. MED-1: Underscore-prefixed AQ. labels cannot bypass secret-label guard
    expect(containsSecretKeyPattern('key_AQ.Ab8RN6VertexExpressSecretKey1234')).toBe(true);
    expect(() => validateKeyLabel('prod_AQ.Ab8RN6VertexExpressSecretKey1234')).toThrow(
      CloudApiError,
    );

    // 5. HIGH-2: Blocked upstream hosts throw 400 UPSTREAM_HOST_BLOCKED instead of downgrading into cooldown
    const blockedPool = new GeminiKeyPool({
      store,
      env: { KEY_ENCRYPTION_SECRET: 'vault-vertex-probe-secret-2026' },
      clock: () => BASE_NOW,
      allowedUpstreamHosts: ['api.openai.com'],
      fetchFn: strictFetch,
    });
    await expect(blockedPool.probeKeyById(created[0]!.id)).rejects.toMatchObject({
      status: 400,
      code: 'UPSTREAM_HOST_BLOCKED',
    });

    // 6. MED-2 & MED-3: classifyGeminiHttpError extracts safe canonical diagnostics without leaking raw bodies/secrets
    const geoRes = new Response(
      JSON.stringify({
        error: {
          code: 400,
          status: 'FAILED_PRECONDITION',
          message: 'User location is not supported for the API use. echo=AQ.LeakedSecret9999888877776666',
        },
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
    const geoClass = await classifyGeminiHttpError(geoRes, 'ai_studio');
    expect(geoClass.status).toBe(400);
    expect(geoClass.diagnostic).toEqual({
      httpStatus: 400,
      surface: 'ai_studio',
      grpcStatus: 'FAILED_PRECONDITION',
      hint: 'location_unsupported',
    });
    expect(JSON.stringify(geoClass)).not.toContain('AQ.LeakedSecret');

    // 403 mentioning "publisher model" + disabled service MUST classify as service_disabled, NOT model_not_found
    const disabledRes = new Response(
      JSON.stringify({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: 'Vertex AI API has not been used in project 123 before or it is disabled for publisher model gemini-3.1-flash-lite.',
          details: [{ reason: 'SERVICE_DISABLED' }],
        },
      }),
      { status: 403, headers: { 'Content-Type': 'application/json' } },
    );
    const disabledClass = await classifyGeminiHttpError(disabledRes, 'vertex_express');
    expect(disabledClass.status).toBe(403);
    expect(disabledClass.diagnostic).toEqual({
      httpStatus: 403,
      surface: 'vertex_express',
      grpcStatus: 'PERMISSION_DENIED',
      errorReason: 'SERVICE_DISABLED',
      hint: 'service_disabled',
    });

    // 400 ACCESS_TOKEN_TYPE_UNSUPPORTED maps to 401 for quarantine & alternate-surface retry
    const unsupportedTokRes = new Response(
      JSON.stringify({
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Unsupported auth token format',
          details: [{ reason: 'ACCESS_TOKEN_TYPE_UNSUPPORTED' }],
        },
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
    const unsupportedClass = await classifyGeminiHttpError(unsupportedTokRes, 'ai_studio');
    expect(unsupportedClass.status).toBe(401);
    expect(unsupportedClass.diagnostic?.hint).toBe('auth_type_unsupported');
  });
});
