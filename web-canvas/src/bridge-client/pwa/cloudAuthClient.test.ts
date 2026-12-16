import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCloudAuthTokenProvider, setCloudAuthTokenProvider } from '../aiServiceConfig';
import { makeMemoryStorage } from '../testCatalogFixtures';
import {
  CLOUD_SESSION_STORAGE_KEY,
  CloudAuthClient,
  CloudSessionManager,
  extractAndScrubOAuthCallback,
  mapOAuthErrorToUserMessage,
} from './cloudAuthClient';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  setCloudAuthTokenProvider(null);
});

describe('CloudAuthClient', () => {
  it('fetches auth providers and gracefully falls back on 404', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          emailPassword: true,
          registrationEnabled: true,
          providers: {
            google: { enabled: true, displayName: 'Google' },
            facebook: { enabled: false, displayName: 'Facebook' },
            github: { enabled: true, displayName: 'GitHub' },
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: 'NOT_FOUND' }, 404));

    const client = new CloudAuthClient({
      baseUrl: 'https://api.keyleaf.dev',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const configured = await client.getAuthProviders();
    expect(configured.emailPassword).toBe(true);
    expect(configured.providers.google.enabled).toBe(true);
    expect(configured.providers.facebook.enabled).toBe(false);
    expect(configured.providers.github.enabled).toBe(true);

    const fallback = await client.getAuthProviders();
    expect(fallback.emailPassword).toBe(true);
    expect(fallback.providers.google.enabled).toBe(false);
    expect(fallback.providers.facebook.enabled).toBe(false);
    expect(fallback.providers.github.enabled).toBe(false);
  });

  it('builds OAuth start URL and exchanges one-time OAuth code', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.keyleaf.dev/v1/auth/oauth/exchange');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ code: 'one_time_code_abc' });
      return jsonResponse({
        accessToken: 'jwt_access_1',
        refreshToken: 'ref_1',
        expiresAt: 1_800_000_000_000,
        tokenType: 'Bearer',
        user: {
          id: 'u_1',
          email: 'ada@uni.edu',
          displayName: 'Ada Lovelace',
          role: 'user',
          status: 'active',
        },
      });
    });

    const client = new CloudAuthClient({
      baseUrl: 'https://api.keyleaf.dev',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const startUrl = client.buildOAuthStartUrl('google', 'https://app.keyleaf.dev/');
    expect(startUrl).toBe(
      'https://api.keyleaf.dev/v1/auth/oauth/google/start?return_to=https%3A%2F%2Fapp.keyleaf.dev%2F',
    );

    const exchanged = await client.exchangeOAuthCode('one_time_code_abc');
    expect(exchanged.accessToken).toBe('jwt_access_1');
    expect(exchanged.user.email).toBe('ada@uni.edu');
  });

  it('maps auth error codes to clean user messages', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'INVALID_CREDENTIALS' }, 401))
      .mockResolvedValueOnce(jsonResponse({ error: 'EMAIL_ALREADY_EXISTS' }, 409));

    const client = new CloudAuthClient({
      baseUrl: 'https://api.keyleaf.dev',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    await expect(client.login({ email: 'a@b.com', password: 'wrongpass' })).rejects.toMatchObject({
      name: 'CloudAuthError',
      code: 'INVALID_CREDENTIALS',
      status: 401,
    });
    await expect(
      client.register({ email: 'a@b.com', password: 'password123', displayName: 'Ada' }),
    ).rejects.toMatchObject({
      name: 'CloudAuthError',
      code: 'EMAIL_ALREADY_EXISTS',
      status: 409,
    });
    expect(mapOAuthErrorToUserMessage('PROVIDER_NOT_CONFIGURED')).toContain('not enabled');
  });

  it('extracts and immediately scrubs oauth_code and oauth_error from URL', () => {
    const replaceState = vi.fn();
    const fakeWin = {
      location: {
        href: 'https://app.keyleaf.dev/workspace?foo=1&oauth_code=secret_code_99',
        origin: 'https://app.keyleaf.dev',
        pathname: '/workspace',
        search: '?foo=1&oauth_code=secret_code_99',
        hash: '',
      },
      history: { state: null, replaceState },
    } as unknown as Window;

    const extracted = extractAndScrubOAuthCallback(fakeWin);
    expect(extracted.code).toBe('secret_code_99');
    expect(extracted.error).toBeNull();
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/workspace?foo=1');
  });
});

describe('CloudSessionManager', () => {
  it('keeps accessToken in RAM only, persists refreshToken to sessionStorage, deduplicates refresh, and wipes on setBaseUrl', async () => {
    const now = 1_700_000_000_000;
    const storage = makeMemoryStorage();
    let refreshCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/auth/login')) {
        return jsonResponse({
          accessToken: 'access_initial',
          refreshToken: 'refresh_initial',
          expiresAt: now + 30_000, // expires within 60s skew -> triggers refresh on next token read
          tokenType: 'Bearer',
          user: {
            id: 'u_42',
            email: 'student@uni.edu',
            displayName: 'Student',
            role: 'user',
            status: 'active',
          },
        });
      }
      if (url.endsWith('/v1/auth/refresh')) {
        refreshCalls += 1;
        return jsonResponse({
          accessToken: `access_rotated_${refreshCalls}`,
          refreshToken: `refresh_rotated_${refreshCalls}`,
          expiresAt: now + 900_000,
          tokenType: 'Bearer',
          user: {
            id: 'u_42',
            email: 'student@uni.edu',
            displayName: 'Student',
            role: 'user',
            status: 'active',
          },
        });
      }
      if (url.endsWith('/v1/auth/logout')) {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ error: 'NOT_FOUND' }, 404);
    });

    const manager = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      sessionStorage: storage,
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    await manager.signInWithPassword('student@uni.edu', 'password123');

    // Verify accessToken is NOT written to storage
    const storedRaw = storage.getItem(CLOUD_SESSION_STORAGE_KEY);
    expect(storedRaw).toBeTruthy();
    expect(storedRaw).not.toContain('access_initial');
    expect(storedRaw).toContain('refresh_initial');

    // Verify global cloud auth token provider was registered
    const provider = getCloudAuthTokenProvider();
    expect(provider).not.toBeNull();

    // Concurrent calls to getValidAccessToken when near expiry should deduplicate into ONE /v1/auth/refresh
    const [t1, t2] = await Promise.all([
      manager.getValidAccessToken(),
      manager.getValidAccessToken(),
    ]);
    expect(refreshCalls).toBe(1);
    expect(t1).toBe('access_rotated_1');
    expect(t2).toBe('access_rotated_1');

    // Switching server address wipes session & clears storage immediately
    manager.setBaseUrl('https://other.keyleaf.dev');
    expect(manager.getSnapshot().authenticated).toBe(false);
    expect(storage.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();
    expect(getCloudAuthTokenProvider()).toBeNull();

    manager.dispose();
  });

  it('restores session across reload via persisted refreshToken and clears on 401 expiry', async () => {
    let now = 1_700_000_000_000;
    const storage = makeMemoryStorage();
    storage.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'https://api.keyleaf.dev',
        refreshToken: 'refresh_saved',
        expiresAt: now + 600_000,
        provider: 'google',
        user: {
          id: 'u_9',
          email: 'lin@uni.edu',
          displayName: 'Lin',
          role: 'user',
          status: 'active',
        },
      }),
    );

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          accessToken: 'access_restored',
          refreshToken: 'refresh_next',
          expiresAt: now + 900_000,
          tokenType: 'Bearer',
          user: {
            id: 'u_9',
            email: 'lin@uni.edu',
            displayName: 'Lin',
            role: 'user',
            status: 'active',
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: 'AUTH_REQUIRED' }, 401));

    const onSessionExpired = vi.fn();
    const manager = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      sessionStorage: storage,
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
      onSessionExpired,
    });

    const restored = await manager.restoreSession();
    expect(restored).toBe(true);
    expect(manager.getSnapshot().authenticated).toBe(true);
    expect(manager.getSnapshot().provider).toBe('google');
    expect(await manager.getValidAccessToken()).toBe('access_restored');

    // Advance clock past expiry so next token read refreshes and hits 401 -> clears stored session cleanly
    now += 1_000_000;
    const expiredToken = await manager.getValidAccessToken();
    expect(expiredToken).toBeNull();
    expect(manager.getSnapshot().authenticated).toBe(false);
    expect(storage.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it('preserves matching sessionStorage across null -> detected same-origin setBaseUrl reload while ignoring foreign origins', async () => {
    const now = 1_700_000_000_000;
    const storage = makeMemoryStorage();
    storage.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'http://127.0.0.1:8787',
        refreshToken: 'refresh_same_origin',
        expiresAt: now + 600_000,
        provider: 'email',
        user: {
          id: 'u_reload',
          email: 'reload@uni.edu',
          displayName: 'Reload User',
          role: 'user',
          status: 'active',
        },
      }),
    );

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('http://127.0.0.1:8787/v1/auth/refresh');
      return jsonResponse({
        accessToken: 'access_after_reload',
        refreshToken: 'refresh_after_reload',
        expiresAt: now + 900_000,
        tokenType: 'Bearer',
        user: {
          id: 'u_reload',
          email: 'reload@uni.edu',
          displayName: 'Reload User',
          role: 'user',
          status: 'active',
        },
      });
    });

    // 1. Foreign origin detected from null must NOT load http://127.0.0.1:8787 session
    const foreignManager = new CloudSessionManager({
      baseUrl: null,
      sessionStorage: storage,
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
      registerGlobalTokenProvider: false,
    });
    foreignManager.setBaseUrl('https://other.keyleaf.dev');
    expect(foreignManager.getSnapshot().authenticated).toBe(false);
    expect(await foreignManager.restoreSession()).toBe(false);
    foreignManager.dispose();

    // 2. Matching origin detected from null restores persisted session cleanly
    const manager = new CloudSessionManager({
      baseUrl: null,
      sessionStorage: storage,
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    manager.setBaseUrl('http://127.0.0.1:8787');
    expect(manager.getSnapshot().authenticated).toBe(true);
    expect(manager.getSnapshot().user?.email).toBe('reload@uni.edu');
    expect(await manager.restoreSession()).toBe(true);
    expect(await manager.getValidAccessToken()).toBe('access_after_reload');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Switching away from an already-bound origin still wipes sessionStorage immediately
    manager.setBaseUrl('https://other.keyleaf.dev');
    expect(manager.getSnapshot().authenticated).toBe(false);
    expect(storage.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();
    manager.dispose();
  });
});
