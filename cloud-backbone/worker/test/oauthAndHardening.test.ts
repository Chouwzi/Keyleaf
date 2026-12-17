import { describe, expect, test } from 'bun:test';
import { encodeBytesToBase64Url, type PublicJwk } from '../src/auth';
import { createCloudBackboneWorker } from '../src/index';
import type { D1DatabaseLike, WorkerEnv } from '../src/types';
import { generateTestEs256PrivateJwkJson, SqliteD1TestDatabase } from './d1Harness';
import { InMemoryAdminStore } from './inMemoryStores';

const BASE_NOW = 1_798_000_000_000;

async function createRsaIdTokenFixture(claims: Record<string, unknown>, kid = 'google-test-kid') {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const publicJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as PublicJwk;
  publicJwk.kid = kid;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';

  const enc = new TextEncoder();
  const headerB64 = encodeBytesToBase64Url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })));
  const payloadB64 = encodeBytesToBase64Url(enc.encode(JSON.stringify(claims)));
  const sigBuf = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    pair.privateKey,
    enc.encode(`${headerB64}.${payloadB64}`),
  );
  const sigB64 = encodeBytesToBase64Url(new Uint8Array(sigBuf));
  return {
    idToken: `${headerB64}.${payloadB64}.${sigB64}`,
    publicJwk,
  };
}

async function buildGoogleTokenResponse(params: {
  aud: string;
  sub: string;
  email: string;
  name: string;
  nonce: string;
  nowSec: number;
  accessToken: string;
}): Promise<{ response: Response; publicJwk: PublicJwk }> {
  const fixture = await createRsaIdTokenFixture({
    iss: 'https://accounts.google.com',
    aud: params.aud,
    sub: params.sub,
    email: params.email,
    email_verified: true,
    name: params.name,
    nonce: params.nonce,
    iat: params.nowSec - 10,
    exp: params.nowSec + 3600,
  });
  return {
    publicJwk: fixture.publicJwk,
    response: new Response(
      JSON.stringify({ access_token: params.accessToken, id_token: fixture.idToken }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  };
}

function extractCookiePair(setCookieHeader: string | null): string {
  expect(setCookieHeader).toBeTruthy();
  return setCookieHeader!.split(';')[0]!;
}

describe('Zero-Dep Social OAuth, Truthful /v1/models, BYOK Guard, D1 Health Fast Path & Unified Hosting', () => {
  test('GET /v1/models truthfully reports serverModeAvailable and serverModeReason based on real AI keys, plus HSTS & CORS X-Keyleaf-Duration-Ms', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwk = await generateTestEs256PrivateJwkJson('models-truth-1');
    const worker = createCloudBackboneWorker({ clock: () => BASE_NOW, logSink: () => {} });

    const baseEnv: WorkerEnv = {
      DB: db,
      AUTH_JWT_PRIVATE_JWK: privateJwk,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ALLOWED_ORIGINS: 'https://app.keyleaf.dev',
      ADMIN_BOOTSTRAP_EMAIL: 'admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'AdminPassword!2026',
      KEY_ENCRYPTION_SECRET: 'vault-secret-for-truthful-models-test',
    };

    try {
      // 1. Zero AI provider keys -> serverModeAvailable: false + serverModeReason: 'no_provider_keys'
      const noKeyRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/models', {
          headers: { Origin: 'https://app.keyleaf.dev' },
        }),
        baseEnv,
      );
      expect(noKeyRes.status).toBe(200);
      expect(noKeyRes.headers.get('strict-transport-security')).toContain('max-age=31536000');
      expect(noKeyRes.headers.get('access-control-allow-headers')).toContain('X-Keyleaf-Duration-Ms');
      const noKeyBody = (await noKeyRes.json()) as Record<string, unknown>;
      expect(noKeyBody['serverModeAvailable']).toBe(false);
      expect(noKeyBody['serverModeReason']).toBe('no_provider_keys');
      expect(noKeyBody['byokSupported']).toBeUndefined();

      // 2. Placeholder env key still counts as unconfigured
      const placeholderRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/models'),
        { ...baseEnv, GEMINI_API_KEY: 'REPLACE_WITH_LOCAL_GEMINI_KEY' },
      );
      const placeholderBody = (await placeholderRes.json()) as Record<string, unknown>;
      expect(placeholderBody['serverModeAvailable']).toBe(false);
      expect(placeholderBody['serverModeReason']).toBe('no_provider_keys');

      // 3. Adding a DB Gemini key flips serverModeAvailable -> true
      const adminLogin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'admin@keyleaf.dev', password: 'AdminPassword!2026' }),
          }),
          baseEnv,
        )
      ).json()) as { accessToken: string };

      const addKeyRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/providers/gemini/keys', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminLogin.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ apiKey: 'AIzaSyTruthfulCatalogKey0001', label: 'Primary' }),
        }),
        baseEnv,
      );
      expect(addKeyRes.status).toBe(201);

      const withDbKeyRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/models'),
        baseEnv,
      );
      const withDbKeyBody = (await withDbKeyRes.json()) as Record<string, unknown>;
      expect(withDbKeyBody['serverModeAvailable']).toBe(true);
      expect(withDbKeyBody['serverModeReason']).toBeUndefined();

      // 4. Disabling hosted synthesis via admin config -> serverModeAvailable: false + serverModeReason: 'disabled'
      const disableRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/system/config', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminLogin.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ features: { hostedSynthesisEnabled: false } }),
        }),
        baseEnv,
      );
      expect(disableRes.status).toBe(200);

      const disabledRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/models'),
        baseEnv,
      );
      const disabledBody = (await disabledRes.json()) as Record<string, unknown>;
      expect(disabledBody['serverModeAvailable']).toBe(false);
      expect(disabledBody['serverModeReason']).toBe('disabled');
    } finally {
      db.close();
    }
  });

  test('accessMode === "byok" user is blocked (403 FORBIDDEN) on POST /v1/synthesis/:action with zero quota deducted', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwk = await generateTestEs256PrivateJwkJson('byok-guard-1');
    let upstreamCalls = 0;
    const worker = createCloudBackboneWorker({
      clock: () => BASE_NOW,
      logSink: () => {},
      fetchFn: (async () => {
        upstreamCalls += 1;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });

    const env: WorkerEnv = {
      DB: db,
      AUTH_JWT_PRIVATE_JWK: privateJwk,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'AdminPassword!2026',
      GEMINI_API_KEY: 'AIzaSyByokGuardTestKey0001',
    };

    try {
      const adminLogin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'admin@keyleaf.dev', password: 'AdminPassword!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string };

      const regUser = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'byok-user@keyleaf.dev', password: 'UserPassword!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string; user: { id: string } };

      const patchMode = await worker.fetch(
        new Request(`https://api.keyleaf.dev/v1/admin/users/${regUser.user.id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminLogin.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ accessMode: 'byok' }),
        }),
        env,
      );
      expect(patchMode.status).toBe(200);

      const synthRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/ask', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${regUser.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lectureId: 'lec-1', question: 'Summarize', existingBlocks: [] }),
        }),
        env,
      );
      expect(synthRes.status).toBe(403);
      expect(((await synthRes.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
      expect(upstreamCalls).toBe(0);

      const userRow = await db
        .prepare(`SELECT monthly_requests_used FROM users WHERE id = ?`)
        .bind(regUser.user.id)
        .first<{ monthly_requests_used: number }>();
      expect(userRow?.monthly_requests_used).toBe(0);

      // InMemoryAdminStore enforces the same entitlement boundary directly.
      const memStore = new InMemoryAdminStore({ clock: () => BASE_NOW });
      const memUser = await memStore.createUser({
        email: 'mem-byok@keyleaf.dev',
        accessMode: 'byok',
      });
      await expect(memStore.reserveSynthesisRequest(memUser.id, BASE_NOW)).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  test('GET /v1/health without Origin hits zero D1 queries and GET /v1/admin/errors supports ?search=', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwk = await generateTestEs256PrivateJwkJson('health-fast-1');
    let prepareCount = 0;
    const spyDb: D1DatabaseLike = {
      prepare(query: string) {
        prepareCount += 1;
        return db.prepare(query);
      },
      batch(stmts) {
        return db.batch(stmts);
      },
      exec: db.exec ? (q) => db.exec!(q) : undefined,
    };

    const worker = createCloudBackboneWorker({ clock: () => BASE_NOW, logSink: () => {} });
    const env: WorkerEnv = {
      DB: spyDb,
      AUTH_JWT_PRIVATE_JWK: privateJwk,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'AdminPassword!2026',
    };

    try {
      const healthRes = await worker.fetch(new Request('https://api.keyleaf.dev/v1/health'), env);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('strict-transport-security')).toContain('max-age=31536000');
      expect(prepareCount).toBe(0);

      // Log into admin & record two error rows, then filter via ?search=
      const adminLogin = (await (
        await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'admin@keyleaf.dev', password: 'AdminPassword!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string };

      await db
        .prepare(
          `INSERT INTO server_error_logs (request_id, route, method, status_code, error_code, severity, latency_ms, summary, created_at)
           VALUES ('req-alpha-111', '/v1/synthesis/ask', 'POST', 502, 'SYNTHESIS_UNAVAILABLE', 'error', 120, 'Upstream synthesis failure', ?)`,
        )
        .bind(BASE_NOW)
        .run();
      await db
        .prepare(
          `INSERT INTO server_error_logs (request_id, route, method, status_code, error_code, severity, latency_ms, summary, created_at)
           VALUES ('req-beta-222', '/v1/audio/lec-1', 'PUT', 503, 'STORAGE_UNAVAILABLE', 'error', 40, 'Storage disabled', ?)`,
        )
        .bind(BASE_NOW + 1)
        .run();

      const searchRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/admin/errors?search=req-alpha', {
          headers: { Authorization: `Bearer ${adminLogin.accessToken}` },
        }),
        env,
      );
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as { items: Array<{ requestId: string }> };
      expect(searchBody.items.map((i) => i.requestId)).toEqual(['req-alpha-111']);
    } finally {
      db.close();
    }
  });

  test('Social OAuth (Google, GitHub, Facebook): providers status, PKCE+state cookie, single-use exchange, admin/Facebook takeover blocks, and /v1/admin/providers', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwk = await generateTestEs256PrivateJwkJson('oauth-test-1');
    const nowSec = Math.floor(BASE_NOW / 1000);

    let nextGoogleNonce = '';
    let nextGoogleEmail = 'student@keyleaf.dev';
    let nextGoogleSub = 'google-sub-1001';
    let nextFacebookEmail = 'fb-new@keyleaf.dev';
    let nextFacebookId = 'fb-user-9001';
    let lastGoogleJwks: PublicJwk | null = null;
    let observedFbProof = '';

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        const body = String(init?.body ?? '');
        expect(body).toContain('code_verifier=');
        const built = await buildGoogleTokenResponse({
          aud: 'google-client-id-123',
          sub: nextGoogleSub,
          email: nextGoogleEmail,
          name: 'Ada Student',
          nonce: nextGoogleNonce,
          nowSec,
          accessToken: 'g-access',
        });
        lastGoogleJwks = built.publicJwk;
        return built.response;
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        expect(String(init?.body ?? '')).toContain('code_verifier=');
        return new Response(JSON.stringify({ access_token: 'gh-token-xyz' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ id: 424242, login: 'octocat', name: 'Octo Cat' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://api.github.com/user/emails') {
        return new Response(
          JSON.stringify([
            { email: 'unverified@example.com', primary: false, verified: false },
            { email: 'gh-user@keyleaf.dev', primary: true, verified: true },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://graph.facebook.com/v21.0/oauth/access_token') {
        expect(init?.method).toBe('POST');
        expect(String(init?.body ?? '')).toContain('code_verifier=');
        return new Response(JSON.stringify({ access_token: 'fb-access-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('https://graph.facebook.com/v21.0/me?')) {
        const u = new URL(url);
        observedFbProof = u.searchParams.get('appsecret_proof') ?? '';
        return new Response(
          JSON.stringify({ id: nextFacebookId, name: 'FB Learner', email: nextFacebookEmail }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('unexpected url', { status: 500 });
    }) as typeof fetch;

    const worker = createCloudBackboneWorker({
      clock: () => BASE_NOW,
      logSink: () => {},
      fetchFn: mockFetch,
      googleJwksResolver: async () => ({ keys: lastGoogleJwks ? [lastGoogleJwks] : [] }),
    });

    const unconfiguredEnv: WorkerEnv = {
      DB: db,
      AUTH_JWT_PRIVATE_JWK: privateJwk,
      AUTH_JWT_ISSUER: 'https://keyleaf.test/v1/auth',
      ALLOWED_ORIGINS: 'https://app.keyleaf.dev',
      ADMIN_BOOTSTRAP_EMAIL: 'admin@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'AdminPassword!2026',
    };

    const configuredEnv: WorkerEnv = {
      ...unconfiguredEnv,
      GOOGLE_CLIENT_ID: 'google-client-id-123',
      GOOGLE_CLIENT_SECRET: 'google-client-secret-456',
      GITHUB_CLIENT_ID: 'github-client-id-123',
      GITHUB_CLIENT_SECRET: 'github-client-secret-456',
      FACEBOOK_APP_ID: 'fb-app-id-123',
      FACEBOOK_APP_SECRET: 'fb-app-secret-456',
    };

    try {
      // 1. Unconfigured providers -> all enabled:false, /start returns 503 PROVIDER_NOT_CONFIGURED
      const provOff = (await (
        await worker.fetch(new Request('https://keyleaf.test/v1/auth/providers'), unconfiguredEnv)
      ).json()) as {
        emailPassword: boolean;
        registrationEnabled: boolean;
        providers: Record<string, { enabled: boolean; displayName: string }>;
      };
      expect(provOff.emailPassword).toBe(true);
      expect(provOff.registrationEnabled).toBe(true);
      expect(provOff.providers['google']).toEqual({ enabled: false, displayName: 'Google' });
      expect(provOff.providers['facebook']).toEqual({ enabled: false, displayName: 'Facebook' });
      expect(provOff.providers['github']).toEqual({ enabled: false, displayName: 'GitHub' });

      const startUnconfigured = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/oauth/google/start'),
        unconfiguredEnv,
      );
      expect(startUnconfigured.status).toBe(503);
      expect(((await startUnconfigured.json()) as { error: { code: string } }).error.code).toBe(
        'PROVIDER_NOT_CONFIGURED',
      );

      // 2. Configured providers -> enabled:true; open redirect rejected!
      const provOn = (await (
        await worker.fetch(new Request('https://keyleaf.test/v1/auth/providers'), configuredEnv)
      ).json()) as { providers: Record<string, { enabled: boolean }> };
      expect(provOn.providers['google']?.enabled).toBe(true);
      expect(provOn.providers['github']?.enabled).toBe(true);
      expect(provOn.providers['facebook']?.enabled).toBe(true);

      const badReturn = await worker.fetch(
        new Request(
          'https://keyleaf.test/v1/auth/oauth/google/start?return_to=https://evil.example/phish',
        ),
        configuredEnv,
      );
      expect(badReturn.status).toBe(400);

      // 3. Google OAuth full flow: start -> callback -> single-use exchange -> replay fails (401)
      const gStart = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/oauth/google/start?return_to=https://keyleaf.test/app/'),
        configuredEnv,
      );
      expect(gStart.status).toBe(302);
      const gLoc = new URL(gStart.headers.get('location')!);
      expect(gLoc.origin).toBe('https://accounts.google.com');
      expect(gLoc.searchParams.get('code_challenge_method')).toBe('S256');
      const gState = gLoc.searchParams.get('state')!;
      nextGoogleNonce = gLoc.searchParams.get('nonce')!;
      const gSetCookie = gStart.headers.get('set-cookie')!;
      expect(gSetCookie).toContain('HttpOnly');
      expect(gSetCookie).toContain('SameSite=Lax');
      expect(gSetCookie).toContain('Secure');

      // Wrong state rejected cleanly with ?oauth_error=invalid_state
      const gBadState = await worker.fetch(
        new Request(
          'https://keyleaf.test/v1/auth/oauth/google/callback?state=tampered&code=auth-code-1',
          { headers: { Cookie: extractCookiePair(gSetCookie) } },
        ),
        configuredEnv,
      );
      expect(gBadState.status).toBe(302);
      expect(gBadState.headers.get('location')).toBe('https://keyleaf.test/app/?oauth_error=invalid_state');

      // Valid callback redirects with short-lived oauth_code (NO accessToken/refreshToken in URL!)
      const gCallback = await worker.fetch(
        new Request(
          `https://keyleaf.test/v1/auth/oauth/google/callback?state=${encodeURIComponent(gState)}&code=auth-code-1`,
          { headers: { Cookie: extractCookiePair(gSetCookie) } },
        ),
        configuredEnv,
      );
      expect(gCallback.status).toBe(302);
      expect(gCallback.headers.get('cache-control')).toBe('no-store');
      expect(gCallback.headers.get('referrer-policy')).toBe('no-referrer');
      expect(gCallback.headers.get('set-cookie')).toContain('Max-Age=0');
      const cbRedirect = new URL(gCallback.headers.get('location')!);
      expect(cbRedirect.origin + cbRedirect.pathname).toBe('https://keyleaf.test/app/');
      const oauthCode = cbRedirect.searchParams.get('oauth_code')!;
      expect(oauthCode.length).toBeGreaterThan(20);
      expect(cbRedirect.toString()).not.toContain('accessToken');
      expect(cbRedirect.toString()).not.toContain('refreshToken');

      // Exchange one-time code for ES256 session tokens
      const exchangeRes = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/oauth/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: oauthCode }),
        }),
        configuredEnv,
      );
      expect(exchangeRes.status).toBe(200);
      const session = (await exchangeRes.json()) as {
        accessToken: string;
        refreshToken: string;
        tokenType: string;
        user: { email: string; displayName: string; role: string };
      };
      expect(session.tokenType).toBe('Bearer');
      expect(session.user.email).toBe('student@keyleaf.dev');
      expect(session.user.displayName).toBe('Ada Student');
      expect(session.user.role).toBe('user');

      // Replaying the same oauth_code MUST fail closed with 401!
      const replayExchange = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/oauth/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: oauthCode }),
        }),
        configuredEnv,
      );
      expect(replayExchange.status).toBe(401);

      // 4. GitHub OAuth flow succeeds and fetches verified primary email
      const ghStart = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/oauth/github/start'),
        configuredEnv,
      );
      const ghState = new URL(ghStart.headers.get('location')!).searchParams.get('state')!;
      const ghCb = await worker.fetch(
        new Request(
          `https://keyleaf.test/v1/auth/oauth/github/callback?state=${encodeURIComponent(ghState)}&code=gh-code`,
          { headers: { Cookie: extractCookiePair(ghStart.headers.get('set-cookie')) } },
        ),
        configuredEnv,
      );
      const ghCode = new URL(ghCb.headers.get('location')!).searchParams.get('oauth_code')!;
      const ghEx = (await (
        await worker.fetch(
          new Request('https://keyleaf.test/v1/auth/oauth/exchange', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: ghCode }),
          }),
          configuredEnv,
        )
      ).json()) as { user: { email: string } };
      expect(ghEx.user.email).toBe('gh-user@keyleaf.dev');

      // 5. Facebook OAuth uses appsecret_proof, allows brand-new account, and BLOCKS auto-linking existing email
      const fbStart = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/oauth/facebook/start'),
        configuredEnv,
      );
      const fbState = new URL(fbStart.headers.get('location')!).searchParams.get('state')!;
      const fbCb = await worker.fetch(
        new Request(
          `https://keyleaf.test/v1/auth/oauth/facebook/callback?state=${encodeURIComponent(fbState)}&code=fb-code`,
          { headers: { Cookie: extractCookiePair(fbStart.headers.get('set-cookie')) } },
        ),
        configuredEnv,
      );
      expect(observedFbProof).toMatch(/^[0-9a-f]{64}$/);
      expect(new URL(fbCb.headers.get('location')!).searchParams.get('oauth_code')).toBeTruthy();

      // Facebook unverified email colliding with existing user -> blocked with oauth_error=account_exists!
      nextFacebookId = 'fb-attacker-9999';
      nextFacebookEmail = 'student@keyleaf.dev';
      const fbHijackStart = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/oauth/facebook/start'),
        configuredEnv,
      );
      const fbHijackState = new URL(fbHijackStart.headers.get('location')!).searchParams.get('state')!;
      const fbHijackCb = await worker.fetch(
        new Request(
          `https://keyleaf.test/v1/auth/oauth/facebook/callback?state=${encodeURIComponent(fbHijackState)}&code=fb-code-2`,
          { headers: { Cookie: extractCookiePair(fbHijackStart.headers.get('set-cookie')) } },
        ),
        configuredEnv,
      );
      expect(new URL(fbHijackCb.headers.get('location')!).searchParams.get('oauth_error')).toBe(
        'account_exists',
      );

      // 6. Admin email NEVER auto-linked via OAuth (even Google verified email!)
      nextGoogleSub = 'google-admin-attempt';
      nextGoogleEmail = 'admin@keyleaf.dev';
      const adminOAuthStart = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/oauth/google/start'),
        configuredEnv,
      );
      const adminStartUrl = new URL(adminOAuthStart.headers.get('location')!);
      nextGoogleNonce = adminStartUrl.searchParams.get('nonce')!;
      const adminOAuthCb = await worker.fetch(
        new Request(
          `https://keyleaf.test/v1/auth/oauth/google/callback?state=${encodeURIComponent(adminStartUrl.searchParams.get('state')!)}&code=admin-code`,
          { headers: { Cookie: extractCookiePair(adminOAuthStart.headers.get('set-cookie')) } },
        ),
        configuredEnv,
      );
      expect(new URL(adminOAuthCb.headers.get('location')!).searchParams.get('oauth_error')).toBe(
        'admin_oauth_blocked',
      );

      // 7. GET /v1/admin/providers returns AI provider status + OAuth status without leaking secrets
      const adminLogin = (await (
        await worker.fetch(
          new Request('https://keyleaf.test/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'admin@keyleaf.dev', password: 'AdminPassword!2026' }),
          }),
          configuredEnv,
        )
      ).json()) as { accessToken: string };

      const adminProvRes = await worker.fetch(
        new Request('https://keyleaf.test/v1/admin/providers', {
          headers: { Authorization: `Bearer ${adminLogin.accessToken}` },
        }),
        configuredEnv,
      );
      expect(adminProvRes.status).toBe(200);
      const adminProvText = await adminProvRes.text();
      expect(adminProvText).not.toContain('google-client-secret-456');
      expect(adminProvText).not.toContain('fb-app-secret-456');
      expect(adminProvText).not.toContain('github-client-secret-456');
      const adminProv = JSON.parse(adminProvText) as {
        providers: Array<{ id: string }>;
        oauth: Record<string, { configured: boolean; envKeys: string[] }>;
      };
      expect(adminProv.providers.map((p) => p.id)).toEqual(['gemini', 'openai']);
      expect(adminProv.oauth['google']).toEqual({
        configured: true,
        envKeys: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
      });
      expect(adminProv.oauth['facebook']).toEqual({
        configured: true,
        envKeys: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
      });
      expect(adminProv.oauth['github']).toEqual({
        configured: true,
        envKeys: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
      });
    } finally {
      db.close();
    }
  });

  test('Unified single-Worker static routing: /app & /admin 308 redirects, SPA HTML fallbacks, and path-scoped Permissions-Policy/CSP', async () => {
    const worker = createCloudBackboneWorker({ clock: () => BASE_NOW, logSink: () => {} });
    const env: WorkerEnv = {
      ASSETS: {
        fetch: async (req: Request) => {
          const path = new URL(req.url).pathname;
          if (path === '/app/index.html') {
            return new Response('<html>app</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
          }
          if (path === '/admin/index.html') {
            return new Response('<html>admin</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
          }
          return new Response('Not Found', { status: 404 });
        },
      },
    };

    const appSlashRedirect = await worker.fetch(
      new Request('https://keyleaf.test/app?oauth_code=abc123'),
      env,
    );
    expect(appSlashRedirect.status).toBe(308);
    expect(appSlashRedirect.headers.get('location')).toBe('https://keyleaf.test/app/?oauth_code=abc123');

    const adminSlashRedirect = await worker.fetch(
      new Request('https://keyleaf.test/admin?tab=errors'),
      env,
    );
    expect(adminSlashRedirect.status).toBe(308);
    expect(adminSlashRedirect.headers.get('location')).toBe('https://keyleaf.test/admin/?tab=errors');

    // /app/* SPA navigation fallback allows microphone + display-capture and blob media/workers
    const appRoute = await worker.fetch(new Request('https://keyleaf.test/app/lecture/123'), env);
    expect(appRoute.status).toBe(200);
    expect(await appRoute.text()).toBe('<html>app</html>');
    expect(appRoute.headers.get('permissions-policy')).toContain('microphone=(self)');
    expect(appRoute.headers.get('permissions-policy')).toContain('display-capture=(self)');
    expect(appRoute.headers.get('content-security-policy')).toContain("font-src 'self' data:");
    expect(appRoute.headers.get('content-security-policy')).toContain("media-src 'self' blob: data:");
    expect(appRoute.headers.get('content-security-policy')).toContain("worker-src 'self' blob:");
    expect(appRoute.headers.get('strict-transport-security')).toContain('max-age=31536000');

    // /admin/* SPA navigation fallback keeps microphone=() denied
    const adminRoute = await worker.fetch(new Request('https://keyleaf.test/admin/users'), env);
    expect(adminRoute.status).toBe(200);
    expect(await adminRoute.text()).toBe('<html>admin</html>');
    expect(adminRoute.headers.get('permissions-policy')).toContain('microphone=()');
    expect(adminRoute.headers.get('strict-transport-security')).toContain('max-age=31536000');

    // Missing hashed asset under /app/assets/ returns real 404 (not SPA HTML)
    const missingAsset = await worker.fetch(new Request('https://keyleaf.test/app/assets/missing.js'), env);
    expect(missingAsset.status).toBe(404);
  });

  test('PWA static asset headers: /app/sw.js no-cache, /app/manifest.webmanifest Content-Type + cache, /app/icons & /app/screenshots cache, without weakening security headers', async () => {
    const worker = createCloudBackboneWorker({ clock: () => BASE_NOW, logSink: () => {} });
    const env: WorkerEnv = {
      ASSETS: {
        fetch: async (req: Request) => {
          const path = new URL(req.url).pathname;
          if (path === '/app/sw.js') {
            return new Response('self.addEventListener("fetch", () => {});', {
              status: 200,
              headers: { 'Content-Type': 'text/plain' },
            });
          }
          if (path === '/app/manifest.webmanifest') {
            return new Response('{"name":"Keyleaf"}', {
              status: 200,
              headers: { 'Content-Type': 'application/octet-stream' },
            });
          }
          if (path === '/app/icons/icon-192.png') {
            return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
              status: 200,
              headers: { 'Content-Type': 'image/png' },
            });
          }
          if (path === '/app/screenshots/wide-workspace.webp') {
            return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
              status: 200,
              headers: { 'Content-Type': 'image/webp' },
            });
          }
          if (path === '/app/index.html') {
            return new Response('<html>app</html>', {
              status: 200,
              headers: { 'Content-Type': 'text/html' },
            });
          }
          return new Response('Not Found', { status: 404 });
        },
      },
    };

    const assertAppSecurityHeaders = (res: Response) => {
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(res.headers.get('content-security-policy')).toContain("worker-src 'self' blob:");
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
      expect(res.headers.get('permissions-policy')).toContain('microphone=(self)');
    };

    // /app/sw.js must NEVER be stale-cached and gets clean JS Content-Type + full security headers
    const swRes = await worker.fetch(new Request('https://keyleaf.test/app/sw.js'), env);
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
    expect(swRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    assertAppSecurityHeaders(swRes);

    // /app/manifest.webmanifest gets application/manifest+json + 1h cache + full security headers
    const manifestRes = await worker.fetch(
      new Request('https://keyleaf.test/app/manifest.webmanifest'),
      env,
    );
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8');
    expect(manifestRes.headers.get('cache-control')).toBe('public, max-age=3600');
    assertAppSecurityHeaders(manifestRes);

    // /app/icons/* and /app/screenshots/* get clean cache headers + full security headers
    const iconRes = await worker.fetch(
      new Request('https://keyleaf.test/app/icons/icon-192.png'),
      env,
    );
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get('cache-control')).toBe(
      'public, max-age=86400, stale-while-revalidate=604800',
    );
    assertAppSecurityHeaders(iconRes);

    const shotRes = await worker.fetch(
      new Request('https://keyleaf.test/app/screenshots/wide-workspace.webp'),
      env,
    );
    expect(shotRes.status).toBe(200);
    expect(shotRes.headers.get('cache-control')).toBe(
      'public, max-age=86400, stale-while-revalidate=604800',
    );
    assertAppSecurityHeaders(shotRes);

    // Attacker / lookalike paths must NOT match /app/sw.js or /app/manifest.webmanifest rules
    const swLookalike = await worker.fetch(new Request('https://keyleaf.test/app/sw.js.evil'), env);
    expect(swLookalike.status).toBe(404);
    expect(swLookalike.headers.get('cache-control')).toBeNull();
    assertAppSecurityHeaders(swLookalike);

    // Missing .webmanifest (11-char extension) returns real 404 rather than SPA index.html
    const missingManifest = await worker.fetch(
      new Request('https://keyleaf.test/app/other.webmanifest'),
      env,
    );
    expect(missingManifest.status).toBe(404);
    expect(missingManifest.headers.get('content-type')).not.toBe(
      'application/manifest+json; charset=utf-8',
    );
    assertAppSecurityHeaders(missingManifest);
  });

  test('OAuth security regressions: blocks email/password & Facebook pre-hijacking, allows verified Google<->GitHub merge, and blocks promoted-admin OAuth login & exchange', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwk = await generateTestEs256PrivateJwkJson('oauth-sec-reg-1');
    const nowSec = Math.floor(BASE_NOW / 1000);

    let nextGoogleNonce = '';
    let nextGoogleSub = 'g-sub-1';
    let nextGoogleEmail = 'victim-pw@keyleaf.dev';
    let nextGithubId = 777001;
    let nextGithubEmail = 'verified-merge@keyleaf.dev';
    let nextFbId = 'fb-prehijack-1';
    let nextFbEmail = 'victim-fb@keyleaf.dev';
    let lastGoogleJwks: PublicJwk | null = null;

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        const built = await buildGoogleTokenResponse({
          aud: 'g-cid',
          sub: nextGoogleSub,
          email: nextGoogleEmail,
          name: 'Google User',
          nonce: nextGoogleNonce,
          nowSec,
          accessToken: 'g-acc',
        });
        lastGoogleJwks = built.publicJwk;
        return built.response;
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        return new Response(JSON.stringify({ access_token: 'gh-acc' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ id: nextGithubId, login: 'gh-merge', name: 'GH User' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://api.github.com/user/emails') {
        return new Response(
          JSON.stringify([{ email: nextGithubEmail, primary: true, verified: true }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://graph.facebook.com/v21.0/oauth/access_token') {
        return new Response(JSON.stringify({ access_token: 'fb-acc' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('https://graph.facebook.com/v21.0/me?')) {
        return new Response(JSON.stringify({ id: nextFbId, name: 'FB User', email: nextFbEmail }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const worker = createCloudBackboneWorker({
      clock: () => BASE_NOW,
      logSink: () => {},
      fetchFn: mockFetch,
      googleJwksResolver: async () => ({ keys: lastGoogleJwks ? [lastGoogleJwks] : [] }),
    });

    const env: WorkerEnv = {
      DB: db,
      AUTH_JWT_PRIVATE_JWK: privateJwk,
      AUTH_JWT_ISSUER: 'https://keyleaf.test/v1/auth',
      ADMIN_BOOTSTRAP_EMAIL: 'boss@keyleaf.dev',
      ADMIN_BOOTSTRAP_PASSWORD: 'BossPassword!2026',
      GOOGLE_CLIENT_ID: 'g-cid',
      GOOGLE_CLIENT_SECRET: 'g-sec',
      GITHUB_CLIENT_ID: 'gh-cid',
      GITHUB_CLIENT_SECRET: 'gh-sec',
      FACEBOOK_APP_ID: 'fb-id',
      FACEBOOK_APP_SECRET: 'fb-sec',
    };

    const runOAuthCallback = async (provider: 'google' | 'github' | 'facebook') => {
      const startRes = await worker.fetch(
        new Request(`https://keyleaf.test/v1/auth/oauth/${provider}/start`),
        env,
      );
      const loc = new URL(startRes.headers.get('location')!);
      if (provider === 'google') {
        nextGoogleNonce = loc.searchParams.get('nonce')!;
      }
      const state = loc.searchParams.get('state')!;
      const cbRes = await worker.fetch(
        new Request(
          `https://keyleaf.test/v1/auth/oauth/${provider}/callback?state=${encodeURIComponent(state)}&code=code-${provider}`,
          { headers: { Cookie: extractCookiePair(startRes.headers.get('set-cookie')) } },
        ),
        env,
      );
      return new URL(cbRes.headers.get('location')!);
    };

    try {
      // 1. Vector A: Attacker pre-registers victim-pw@keyleaf.dev via email/password (unverified) ->
      //    Victim's Google sign-in MUST be blocked with oauth_error=account_exists!
      const preReg = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'victim-pw@keyleaf.dev', password: 'AttackerPassword!1' }),
        }),
        env,
      );
      expect(preReg.status).toBe(201);

      nextGoogleSub = 'g-victim-pw';
      nextGoogleEmail = 'victim-pw@keyleaf.dev';
      const pwHijackRedirect = await runOAuthCallback('google');
      expect(pwHijackRedirect.searchParams.get('oauth_error')).toBe('account_exists');
      expect(pwHijackRedirect.searchParams.get('oauth_code')).toBeNull();

      // 2. Vector B: Attacker creates account via Facebook OAuth (emailVerified=false) ->
      //    Victim's Google sign-in MUST be blocked with oauth_error=account_exists!
      nextFbId = 'fb-attacker-1';
      nextFbEmail = 'victim-fb@keyleaf.dev';
      const fbCreateRedirect = await runOAuthCallback('facebook');
      expect(fbCreateRedirect.searchParams.get('oauth_code')).toBeTruthy();

      nextGoogleSub = 'g-victim-fb';
      nextGoogleEmail = 'victim-fb@keyleaf.dev';
      const fbHijackRedirect = await runOAuthCallback('google');
      expect(fbHijackRedirect.searchParams.get('oauth_error')).toBe('account_exists');
      expect(fbHijackRedirect.searchParams.get('oauth_code')).toBeNull();

      // 3. Verified Google -> Verified GitHub merge (password_hash=NULL, all existing links verified) STILL works!
      nextGoogleSub = 'g-verified-1';
      nextGoogleEmail = 'verified-merge@keyleaf.dev';
      const gVerifiedCode = (await runOAuthCallback('google')).searchParams.get('oauth_code')!;
      const gSession = (await (
        await worker.fetch(
          new Request('https://keyleaf.test/v1/auth/oauth/exchange', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: gVerifiedCode }),
          }),
          env,
        )
      ).json()) as { user: { id: string } };

      nextGithubId = 777002;
      nextGithubEmail = 'verified-merge@keyleaf.dev';
      const ghMergedCode = (await runOAuthCallback('github')).searchParams.get('oauth_code')!;
      const ghSession = (await (
        await worker.fetch(
          new Request('https://keyleaf.test/v1/auth/oauth/exchange', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: ghMergedCode }),
          }),
          env,
        )
      ).json()) as { user: { id: string } };
      expect(ghSession.user.id).toBe(gSession.user.id);

      // 4. Promoted admin: existing OAuth identity MUST be blocked on callback AND pending exchange code MUST fail (403)!
      // Issue a fresh exchange code right BEFORE promotion to test /v1/auth/oauth/exchange defense-in-depth.
      const prePromoteCode = (await runOAuthCallback('google')).searchParams.get('oauth_code')!;

      const adminLogin = (await (
        await worker.fetch(
          new Request('https://keyleaf.test/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'boss@keyleaf.dev', password: 'BossPassword!2026' }),
          }),
          env,
        )
      ).json()) as { accessToken: string };

      const promoteRes = await worker.fetch(
        new Request(`https://keyleaf.test/v1/admin/users/${gSession.user.id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminLogin.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ role: 'admin' }),
        }),
        env,
      );
      expect(promoteRes.status).toBe(200);

      // 4a. Pending exchange code minted before promotion is rejected with 403 FORBIDDEN!
      const promotedExchange = await worker.fetch(
        new Request('https://keyleaf.test/v1/auth/oauth/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: prePromoteCode }),
        }),
        env,
      );
      expect(promotedExchange.status).toBe(403);

      // 4b. Subsequent OAuth callback for previously linked Google identity is blocked with admin_oauth_blocked!
      const promotedCallback = await runOAuthCallback('google');
      expect(promotedCallback.searchParams.get('oauth_error')).toBe('admin_oauth_blocked');
      expect(promotedCallback.searchParams.get('oauth_code')).toBeNull();
    } finally {
      db.close();
    }
  });
});
