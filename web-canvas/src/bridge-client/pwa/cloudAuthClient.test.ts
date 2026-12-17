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
  vi.unstubAllGlobals();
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

  it('persists default sessions to window.localStorage (surviving new tabs with empty sessionStorage), never writes accessToken, and falls back when localStorage throws', async () => {
    const now = 1_700_000_000_000;
    const local = makeMemoryStorage();
    let session = makeMemoryStorage();
    const listeners = new Map<string, Set<(event: StorageEvent) => void>>();

    vi.stubGlobal('window', {
      get localStorage() {
        return local;
      },
      get sessionStorage() {
        return session;
      },
      addEventListener(type: string, listener: (event: StorageEvent) => void) {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener(type: string, listener: (event: StorageEvent) => void) {
        listeners.get(type)?.delete(listener);
      },
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/auth/login')) {
        return jsonResponse({
          accessToken: 'ram_only_access_1',
          refreshToken: 'persist_refresh_1',
          expiresAt: now + 900_000,
          tokenType: 'Bearer',
          user: {
            id: 'u_chuong',
            email: 'ntd.chuong@gmail.com',
            displayName: 'Chuong Nguyen',
            role: 'user',
            status: 'active',
          },
        });
      }
      if (url.endsWith('/v1/auth/refresh')) {
        const body = JSON.parse(String(init?.body)) as { refreshToken: string };
        expect(body.refreshToken).toBe('persist_refresh_1');
        return jsonResponse({
          accessToken: 'ram_only_access_2',
          refreshToken: 'persist_refresh_2',
          expiresAt: now + 1_800_000,
          tokenType: 'Bearer',
          user: {
            id: 'u_chuong',
            email: 'ntd.chuong@gmail.com',
            displayName: 'Chuong Nguyen',
            role: 'user',
            status: 'active',
          },
        });
      }
      return jsonResponse({ error: 'NOT_FOUND' }, 404);
    });

    // Tab 1 signs in using default browser storage
    const tab1 = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    await tab1.signInWithPassword('ntd.chuong@gmail.com', 'supersecret123');
    tab1.dispose();

    const storedInLocal = local.getItem(CLOUD_SESSION_STORAGE_KEY);
    expect(storedInLocal).toBeTruthy();
    expect(storedInLocal).toContain('persist_refresh_1');
    expect(storedInLocal).not.toContain('ram_only_access_1');
    expect(storedInLocal).not.toContain('supersecret123');
    expect(session.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();

    // Simulate closing the tab & opening a brand-new tab with empty sessionStorage
    session = makeMemoryStorage();
    const tab2 = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(tab2.hasStoredRefreshSession()).toBe(true);
    expect(await tab2.restoreSession()).toBe(true);
    expect(tab2.getSnapshot().authenticated).toBe(true);
    expect(tab2.getSnapshot().user?.email).toBe('ntd.chuong@gmail.com');
    expect(await tab2.getValidAccessToken()).toBe('ram_only_access_2');
    expect(local.getItem(CLOUD_SESSION_STORAGE_KEY)).toContain('persist_refresh_2');
    expect(local.getItem(CLOUD_SESSION_STORAGE_KEY)).not.toContain('ram_only_access_2');
    expect(session.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();
    tab2.dispose();

    // Fallback: when window.localStorage throws, CloudSessionManager falls back to sessionStorage
    const fallbackSession = makeMemoryStorage();
    vi.stubGlobal('window', {
      get localStorage(): Storage {
        throw new Error('SecurityError');
      },
      get sessionStorage() {
        return fallbackSession;
      },
    });
    const fallbackManager = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    await fallbackManager.signInWithPassword('ntd.chuong@gmail.com', 'supersecret123');
    expect(fallbackSession.getItem(CLOUD_SESSION_STORAGE_KEY)).toContain('persist_refresh_1');
    expect(fallbackSession.getItem(CLOUD_SESSION_STORAGE_KEY)).not.toContain('ram_only_access_1');
    fallbackManager.dispose();

    // Explicit `storage` option takes precedence over deprecated `sessionStorage` option
    const explicitStorage = makeMemoryStorage();
    const ignoredSession = makeMemoryStorage();
    const explicitManager = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      storage: explicitStorage,
      sessionStorage: ignoredSession,
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
      registerGlobalTokenProvider: false,
    });
    await explicitManager.signInWithPassword('ntd.chuong@gmail.com', 'supersecret123');
    expect(explicitStorage.getItem(CLOUD_SESSION_STORAGE_KEY)).toContain('persist_refresh_1');
    expect(ignoredSession.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();
    explicitManager.dispose();
  });

  it('migrates legacy window.sessionStorage session into window.localStorage and clears sessionStorage', async () => {
    const now = 1_700_000_000_000;
    const local = makeMemoryStorage();
    const legacySession = makeMemoryStorage();

    legacySession.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'https://api.keyleaf.dev',
        refreshToken: 'legacy_refresh_token',
        expiresAt: now + 600_000,
        provider: 'google',
        user: {
          id: 'u_legacy',
          email: 'legacy@uni.edu',
          displayName: 'Legacy User',
          role: 'user',
          status: 'active',
        },
      }),
    );

    vi.stubGlobal('window', {
      localStorage: local,
      sessionStorage: legacySession,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.keyleaf.dev/v1/auth/refresh');
      expect(JSON.parse(String(init?.body))).toEqual({ refreshToken: 'legacy_refresh_token' });
      return jsonResponse({
        accessToken: 'migrated_access',
        refreshToken: 'migrated_refresh',
        expiresAt: now + 900_000,
        tokenType: 'Bearer',
        user: {
          id: 'u_legacy',
          email: 'legacy@uni.edu',
          displayName: 'Legacy User',
          role: 'user',
          status: 'active',
        },
      });
    });

    const manager = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(manager.hasStoredRefreshSession()).toBe(true);
    expect(local.getItem(CLOUD_SESSION_STORAGE_KEY)).toContain('legacy_refresh_token');
    expect(legacySession.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();
    expect(await manager.restoreSession()).toBe(true);
    expect(local.getItem(CLOUD_SESSION_STORAGE_KEY)).toContain('migrated_refresh');
    expect(legacySession.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();
    manager.dispose();
  });

  it('wipes BOTH localStorage and legacy sessionStorage on signOut, 401 AUTH_REQUIRED, USER_SUSPENDED, and setBaseUrl', async () => {
    const now = 1_700_000_000_000;
    const seedRecord = (refreshToken: string) =>
      JSON.stringify({
        baseUrl: 'https://api.keyleaf.dev',
        refreshToken,
        expiresAt: now + 600_000,
        provider: 'email',
        user: {
          id: 'u_wipe',
          email: 'wipe@uni.edu',
          displayName: 'Wipe User',
          role: 'user',
          status: 'active',
        },
      });

    const runScenario = async (
      action: (mgr: CloudSessionManager) => Promise<void>,
      fetchImpl: (input: RequestInfo | URL) => Promise<Response>,
    ) => {
      const local = makeMemoryStorage();
      const legacy = makeMemoryStorage();
      local.setItem(CLOUD_SESSION_STORAGE_KEY, seedRecord('rt_local'));
      legacy.setItem(CLOUD_SESSION_STORAGE_KEY, seedRecord('rt_legacy'));
      vi.stubGlobal('window', {
        localStorage: local,
        sessionStorage: legacy,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      const onSessionExpired = vi.fn();
      const mgr = new CloudSessionManager({
        baseUrl: 'https://api.keyleaf.dev',
        clock: () => now,
        fetchFn: vi.fn(fetchImpl) as unknown as typeof fetch,
        onSessionExpired,
      });
      await action(mgr);
      expect(local.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();
      expect(legacy.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();
      expect(mgr.getSnapshot().authenticated).toBe(false);
      mgr.dispose();
      return { onSessionExpired };
    };

    // 1. signOut()
    await runScenario(
      async (mgr) => {
        await mgr.signOut();
      },
      async () => new Response(null, { status: 204 }),
    );

    // 2. 401 AUTH_REQUIRED
    const authReq = await runScenario(
      async (mgr) => {
        expect(await mgr.restoreSession()).toBe(false);
      },
      async () => jsonResponse({ error: 'AUTH_REQUIRED' }, 401),
    );
    expect(authReq.onSessionExpired).toHaveBeenCalledTimes(1);

    // 3. USER_SUSPENDED
    const suspended = await runScenario(
      async (mgr) => {
        expect(await mgr.restoreSession()).toBe(false);
      },
      async () => jsonResponse({ error: 'USER_SUSPENDED' }, 403),
    );
    expect(suspended.onSessionExpired).toHaveBeenCalledTimes(1);

    // 4. setBaseUrl()
    await runScenario(
      async (mgr) => {
        mgr.setBaseUrl('https://other.keyleaf.dev');
      },
      async () => jsonResponse({ error: 'NOT_FOUND' }, 404),
    );
  });

  it('coordinates cross-tab rotating refresh tokens (adopts rotated token, aborts when cleared, reacts to storage events)', async () => {
    const now = 1_700_000_000_000;
    const local = makeMemoryStorage();
    const legacy = makeMemoryStorage();
    const storageHandlers = new Set<(event: StorageEvent) => void>();

    vi.stubGlobal('window', {
      localStorage: local,
      sessionStorage: legacy,
      addEventListener(type: string, cb: (event: StorageEvent) => void) {
        if (type === 'storage') storageHandlers.add(cb);
      },
      removeEventListener(type: string, cb: (event: StorageEvent) => void) {
        if (type === 'storage') storageHandlers.delete(cb);
      },
    });

    const emitStorageEvent = (key: string | null, newValue: string | null, storageArea: Storage = local) => {
      const event = { key, newValue, storageArea } as unknown as StorageEvent;
      for (const handler of [...storageHandlers]) {
        handler(event);
      }
    };

    // Seed initial token rt_1
    local.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'https://api.keyleaf.dev',
        refreshToken: 'rt_1',
        expiresAt: now + 600_000,
        provider: 'email',
        user: {
          id: 'u_sync',
          email: 'sync@uni.edu',
          displayName: 'Sync User',
          role: 'user',
          status: 'active',
        },
      }),
    );

    const seenRefreshTokens: string[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { refreshToken: string };
      seenRefreshTokens.push(parsed.refreshToken);
      return jsonResponse({
        accessToken: `at_for_${parsed.refreshToken}`,
        refreshToken: `${parsed.refreshToken}_next`,
        expiresAt: now + 900_000,
        tokenType: 'Bearer',
        user: {
          id: 'u_sync',
          email: 'sync@uni.edu',
          displayName: 'Sync User',
          role: 'user',
          status: 'active',
        },
      });
    });

    const manager = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(storageHandlers.size).toBe(1);

    // 1. Another tab rotates rt_1 -> rt_2 in localStorage BEFORE this tab refreshes (no storage event yet)
    local.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'https://api.keyleaf.dev',
        refreshToken: 'rt_2',
        expiresAt: now + 700_000,
        provider: 'google',
        user: {
          id: 'u_sync',
          email: 'sync@uni.edu',
          displayName: 'Sync User Updated',
          role: 'user',
          status: 'active',
        },
      }),
    );

    expect(await manager.restoreSession()).toBe(true);
    expect(seenRefreshTokens).toEqual(['rt_2']);
    expect(manager.getSnapshot().provider).toBe('google');
    expect(await manager.getValidAccessToken()).toBe('at_for_rt_2');

    // 2. Storage event for SAME user updates refreshToken while preserving valid RAM accessToken
    const changeSpy = vi.fn();
    manager.subscribe(changeSpy);
    const sameUserNext = JSON.stringify({
      baseUrl: 'https://api.keyleaf.dev',
      refreshToken: 'rt_3',
      expiresAt: now + 900_000,
      provider: 'google',
      user: {
        id: 'u_sync',
        email: 'sync@uni.edu',
        displayName: 'Sync User Updated',
        role: 'user',
        status: 'active',
      },
    });
    local.setItem(CLOUD_SESSION_STORAGE_KEY, sameUserNext);
    emitStorageEvent(CLOUD_SESSION_STORAGE_KEY, sameUserNext, local);
    expect(changeSpy).toHaveBeenCalledTimes(1);
    expect(await manager.getValidAccessToken()).toBe('at_for_rt_2');

    // 3. Storage event for DIFFERENT user.id drops stale RAM accessToken
    const otherUserNext = JSON.stringify({
      baseUrl: 'https://api.keyleaf.dev',
      refreshToken: 'rt_other_user',
      expiresAt: now + 900_000,
      provider: 'github',
      user: {
        id: 'u_other',
        email: 'other@uni.edu',
        displayName: 'Other User',
        role: 'user',
        status: 'active',
      },
    });
    local.setItem(CLOUD_SESSION_STORAGE_KEY, otherUserNext);
    emitStorageEvent(CLOUD_SESSION_STORAGE_KEY, otherUserNext, local);
    expect(manager.getSnapshot().user?.id).toBe('u_other');
    expect(await manager.getValidAccessToken()).toBe('at_for_rt_other_user');
    expect(seenRefreshTokens).toEqual(['rt_2', 'rt_other_user']);

    // 4. Another tab signs out via storage event (newValue === null) -> signs out this tab immediately
    local.removeItem(CLOUD_SESSION_STORAGE_KEY);
    emitStorageEvent(CLOUD_SESSION_STORAGE_KEY, null, local);
    expect(manager.getSnapshot().authenticated).toBe(false);
    expect(manager.getSnapshot().user).toBeNull();
    expect(getCloudAuthTokenProvider()).toBeNull();

    // 5. Another tab clears localStorage without storage event before refresh -> aborts without replaying token
    local.setItem(CLOUD_SESSION_STORAGE_KEY, sameUserNext);
    emitStorageEvent(CLOUD_SESSION_STORAGE_KEY, sameUserNext, local);
    local.removeItem(CLOUD_SESSION_STORAGE_KEY);
    const refreshCallsBefore = fetchMock.mock.calls.length;
    expect(await manager.restoreSession()).toBe(false);
    expect(fetchMock.mock.calls.length).toBe(refreshCallsBefore);
    expect(manager.getSnapshot().authenticated).toBe(false);

    // 6. dispose() removes window storage listener cleanly
    manager.dispose();
    expect(storageHandlers.size).toBe(0);
  });

  it('serializes concurrent cross-tab refreshes through navigator.locks so two tabs never replay a single-use refreshToken', async () => {
    const now = 1_700_000_000_000;
    const local = makeMemoryStorage();
    local.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'https://api.keyleaf.dev',
        refreshToken: 'rt_single_use_1',
        expiresAt: now + 600_000,
        provider: 'email',
        user: {
          id: 'u_lock',
          email: 'lock@uni.edu',
          displayName: 'Lock User',
          role: 'user',
          status: 'active',
        },
      }),
    );

    vi.stubGlobal('window', {
      localStorage: local,
      sessionStorage: makeMemoryStorage(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    // Real promise-chain mutex mock for navigator.locks.request
    const requestedLockNames: string[] = [];
    const lockChains = new Map<string, Promise<unknown>>();
    const requestLock = vi.fn(
      async <T,>(name: string, callback: () => Promise<T>): Promise<T> => {
        requestedLockNames.push(name);
        const previous = lockChains.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const nextChain = previous.then(() => gate);
        lockChains.set(name, nextChain);
        await previous;
        try {
          return await callback();
        } finally {
          release();
        }
      },
    );
    vi.stubGlobal('navigator', { locks: { request: requestLock } });

    // Server enforces single-use rotating refresh tokens with reuse detection
    let activeServerRefreshToken = 'rt_single_use_1';
    let rotationStep = 1;
    const receivedTokens: string[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { refreshToken: string };
      receivedTokens.push(body.refreshToken);
      // Simulate network latency so Tab B would race if locks were absent
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (body.refreshToken !== activeServerRefreshToken) {
        return jsonResponse({ error: 'AUTH_REQUIRED' }, 401);
      }
      rotationStep += 1;
      activeServerRefreshToken = `rt_single_use_${rotationStep}`;
      return jsonResponse({
        accessToken: `at_step_${rotationStep}`,
        refreshToken: activeServerRefreshToken,
        expiresAt: now + 900_000,
        tokenType: 'Bearer',
        user: {
          id: 'u_lock',
          email: 'lock@uni.edu',
          displayName: 'Lock User',
          role: 'user',
          status: 'active',
        },
      });
    });

    const tabA = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
      registerGlobalTokenProvider: false,
    });
    const tabB = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
      registerGlobalTokenProvider: false,
    });

    const [restoredA, restoredB] = await Promise.all([
      tabA.restoreSession(),
      tabB.restoreSession(),
    ]);

    expect(restoredA).toBe(true);
    expect(restoredB).toBe(true);
    expect(requestedLockNames).toEqual([
      'keyleaf:cloud_auth_refresh:https://api.keyleaf.dev',
      'keyleaf:cloud_auth_refresh:https://api.keyleaf.dev',
    ]);
    expect(receivedTokens).toEqual(['rt_single_use_1', 'rt_single_use_2']);
    expect(await tabA.getValidAccessToken()).toBe('at_step_2');
    expect(await tabB.getValidAccessToken()).toBe('at_step_3');
    expect(local.getItem(CLOUD_SESSION_STORAGE_KEY)).toContain('rt_single_use_3');

    tabA.dispose();
    tabB.dispose();
  });

  it('aborts in-flight refresh without clobbering localStorage when another tab performs a concurrent fresh login', async () => {
    const now = 1_700_000_000_000;
    const local = makeMemoryStorage();
    local.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'https://api.keyleaf.dev',
        refreshToken: 'rt_old_session',
        expiresAt: now + 600_000,
        provider: 'email',
        user: {
          id: 'u_old',
          email: 'old@uni.edu',
          displayName: 'Old User',
          role: 'user',
          status: 'active',
        },
      }),
    );

    vi.stubGlobal('window', {
      localStorage: local,
      sessionStorage: makeMemoryStorage(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    let resolveRefresh!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    const manager = new CloudSessionManager({
      baseUrl: 'https://api.keyleaf.dev',
      clock: () => now,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const restorePromise = manager.restoreSession();

    // Another tab signs in freshly while this tab's refresh HTTP request is still in flight
    local.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'https://api.keyleaf.dev',
        refreshToken: 'rt_concurrent_fresh_login',
        expiresAt: now + 900_000,
        provider: 'google',
        user: {
          id: 'u_new',
          email: 'new@uni.edu',
          displayName: 'New User',
          role: 'user',
          status: 'active',
        },
      }),
    );

    resolveRefresh(
      jsonResponse({
        accessToken: 'at_stale_old',
        refreshToken: 'rt_stale_old_2',
        expiresAt: now + 900_000,
        tokenType: 'Bearer',
        user: {
          id: 'u_old',
          email: 'old@uni.edu',
          displayName: 'Old User',
          role: 'user',
          status: 'active',
        },
      }),
    );

    expect(await restorePromise).toBe(false);
    // Concurrent fresh login in localStorage MUST NOT be clobbered by stale refresh result
    const storedAfter = local.getItem(CLOUD_SESSION_STORAGE_KEY);
    expect(storedAfter).toContain('rt_concurrent_fresh_login');
    expect(storedAfter).not.toContain('rt_stale_old_2');
    expect(manager.getSnapshot().user?.id).toBe('u_new');
    expect(manager.getSnapshot().provider).toBe('google');
    manager.dispose();
  });

  it('prevents post-dispose refresh commit from scheduling timers or re-registering global token provider while keeping StrictMode dispose->attach working', async () => {
    const now = 1_700_000_000_000;
    const makeSeededStorage = () => {
      const storage = makeMemoryStorage();
      storage.setItem(
        CLOUD_SESSION_STORAGE_KEY,
        JSON.stringify({
          baseUrl: 'https://api.keyleaf.dev',
          refreshToken: 'rt_lifecycle_1',
          expiresAt: now + 600_000,
          provider: 'email',
          user: {
            id: 'u_life',
            email: 'life@uni.edu',
            displayName: 'Life User',
            role: 'user',
            status: 'active',
          },
        }),
      );
      return storage;
    };

    // 1. Permanent dispose() while refresh is in flight -> never re-schedules timer or re-registers token provider
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      let resolvePermRefresh!: (res: Response) => void;
      const permFetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolvePermRefresh = resolve;
          }),
      );
      const permManager = new CloudSessionManager({
        baseUrl: 'https://api.keyleaf.dev',
        storage: makeSeededStorage(),
        clock: () => now,
        fetchFn: permFetch as unknown as typeof fetch,
      });

      const permRestore = permManager.restoreSession();
      permManager.dispose();
      expect(getCloudAuthTokenProvider()).toBeNull();

      setTimeoutSpy.mockClear();
      resolvePermRefresh(
        jsonResponse({
          accessToken: 'at_after_dispose',
          refreshToken: 'rt_after_dispose',
          expiresAt: now + 900_000,
          tokenType: 'Bearer',
          user: {
            id: 'u_life',
            email: 'life@uni.edu',
            displayName: 'Life User',
            role: 'user',
            status: 'active',
          },
        }),
      );

      expect(await permRestore).toBe(false);
      expect(getCloudAuthTokenProvider()).toBeNull();
      expect(setTimeoutSpy).not.toHaveBeenCalled();

      // 2. StrictMode dispose() -> attach() while refresh is in flight -> commits cleanly and schedules timer
      let resolveStrictRefresh!: (res: Response) => void;
      const strictFetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveStrictRefresh = resolve;
          }),
      );
      const strictManager = new CloudSessionManager({
        baseUrl: 'https://api.keyleaf.dev',
        storage: makeSeededStorage(),
        clock: () => now,
        fetchFn: strictFetch as unknown as typeof fetch,
      });

      const strictRestore = strictManager.restoreSession();
      strictManager.dispose();
      strictManager.attach();

      setTimeoutSpy.mockClear();
      resolveStrictRefresh(
        jsonResponse({
          accessToken: 'at_strict_ok',
          refreshToken: 'rt_strict_ok',
          expiresAt: now + 900_000,
          tokenType: 'Bearer',
          user: {
            id: 'u_life',
            email: 'life@uni.edu',
            displayName: 'Life User',
            role: 'user',
            status: 'active',
          },
        }),
      );

      expect(await strictRestore).toBe(true);
      expect(getCloudAuthTokenProvider()).not.toBeNull();
      expect(await strictManager.getValidAccessToken()).toBe('at_strict_ok');
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      strictManager.dispose();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});
