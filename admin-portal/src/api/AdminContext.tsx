import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useToast } from '../ui';
import { validateAdminApiBase } from '../utils/url';
import { AdminApiClient, AdminApiError, type AdminDataSource } from './adminApiClient';
import { SampleAdminDataStore } from './sampleDataStore';
import type { AdminMeResponse } from './types';

export type AdminSessionMode = 'signed_out' | 'live' | 'preview';
export type AdminThemePreference = 'system' | 'light' | 'dark';

export interface AdminContextValue {
  mode: AdminSessionMode;
  apiBase: string;
  adminUser: AdminMeResponse | null;
  client: AdminDataSource;
  theme: 'light' | 'dark';
  themePreference: AdminThemePreference;
  setThemePreference: (pref: AdminThemePreference) => void;
  toggleTheme: () => void;
  signInWithPassword: (email: string, password: string, customApiBase?: string) => Promise<void>;
  signInWithCredential: (credential: string, customApiBase?: string) => Promise<void>;
  enterPreviewMode: () => Promise<void>;
  signOut: () => void;
  refreshNonce: number;
  lastRefreshedAt: string;
  triggerRefresh: () => void;
}

export const STORAGE_CREDENTIAL_KEY = 'keyleaf_admin_session_credential';
export const STORAGE_API_BASE_KEY = 'keyleaf_admin_api_base';
export const STORAGE_THEME_KEY = 'keyleaf_admin_theme';

function readSystemColorScheme(): 'light' | 'dark' {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'light';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function readStoredThemePreference(): AdminThemePreference {
  if (typeof window === 'undefined') return 'system';
  const stored = window.localStorage.getItem(STORAGE_THEME_KEY);
  if (stored === 'light' || stored === 'dark' || stored === 'system') {
    return stored;
  }
  return 'system';
}

function getDefaultApiBase(): string {
  const fromEnv = (import.meta.env?.VITE_ADMIN_API_BASE as string | undefined) ?? '';
  try {
    return validateAdminApiBase(fromEnv);
  } catch {
    return '';
  }
}

function loadStoredApiBase(): string {
  const fallback = getDefaultApiBase();
  if (typeof window === 'undefined') return fallback;
  const stored = window.sessionStorage.getItem(STORAGE_API_BASE_KEY);
  if (stored === null) return fallback;
  try {
    return validateAdminApiBase(stored);
  } catch {
    window.sessionStorage.removeItem(STORAGE_API_BASE_KEY);
    return fallback;
  }
}

function assertAdminProfile(me: AdminMeResponse): AdminMeResponse {
  if (!me || me.role !== 'admin') {
    throw new AdminApiError(
      403,
      'ADMIN_FORBIDDEN',
      'Administrator access is required for Operations Studio.',
    );
  }
  return me;
}

const AdminContext = createContext<AdminContextValue | null>(null);

export interface AdminProviderProps {
  children: ReactNode;
  initialMode?: AdminSessionMode;
  dataSourceOverride?: AdminDataSource;
  fetchImpl?: typeof fetch;
}

export function AdminProvider({
  children,
  initialMode,
  dataSourceOverride,
  fetchImpl,
}: AdminProviderProps) {
  const { pushToast } = useToast();
  const [themePreference, setThemePreferenceState] = useState<AdminThemePreference>(
    readStoredThemePreference,
  );
  const [systemTheme, setSystemTheme] = useState<'light' | 'dark'>(readSystemColorScheme);
  const theme: 'light' | 'dark' = themePreference === 'system' ? systemTheme : themePreference;

  const [apiBase, setApiBase] = useState<string>(loadStoredApiBase);
  const [credential, setCredential] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage.getItem(STORAGE_CREDENTIAL_KEY);
  });

  const [mode, setMode] = useState<AdminSessionMode>(initialMode ?? 'signed_out');
  const [adminUser, setAdminUser] = useState<AdminMeResponse | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [lastRefreshedAt, setLastRefreshedAt] = useState(() => new Date().toISOString());

  const credentialRef = useRef<string | null>(credential);
  credentialRef.current = credential;
  const refreshTokenRef = useRef<string | null>(null);
  const apiBaseRef = useRef<string>(apiBase);
  apiBaseRef.current = apiBase;
  const modeRef = useRef<AdminSessionMode>(mode);
  modeRef.current = mode;
  const sessionEpochRef = useRef(0);

  const sampleStoreRef = useRef<SampleAdminDataStore | null>(null);
  if (!sampleStoreRef.current) {
    sampleStoreRef.current = new SampleAdminDataStore();
  }

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = (matches: boolean) => setSystemTheme(matches ? 'dark' : 'light');
    sync(mql.matches);
    const onChange = (event: MediaQueryListEvent) => sync(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
    }
  }, [theme]);

  const setThemePreference = useCallback((pref: AdminThemePreference) => {
    setThemePreferenceState(pref);
    if (typeof window !== 'undefined') {
      if (pref === 'system') {
        window.localStorage.removeItem(STORAGE_THEME_KEY);
      } else {
        window.localStorage.setItem(STORAGE_THEME_KEY, pref);
      }
    }
  }, []);

  const toggleTheme = useCallback(() => {
    const next = theme === 'light' ? 'dark' : 'light';
    setThemePreference(next);
  }, [setThemePreference, theme]);

  const clearLocalSession = useCallback(() => {
    sessionEpochRef.current += 1;
    credentialRef.current = null;
    refreshTokenRef.current = null;
    const defaultBase = getDefaultApiBase();
    apiBaseRef.current = defaultBase;
    sampleStoreRef.current = new SampleAdminDataStore();
    setCredential(null);
    setApiBase(defaultBase);
    setAdminUser(null);
    setMode('signed_out');
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem(STORAGE_CREDENTIAL_KEY);
      window.sessionStorage.removeItem(STORAGE_API_BASE_KEY);
    }
  }, []);

  const signOut = useCallback(() => {
    const activeToken = credentialRef.current;
    const activeRefresh = refreshTokenRef.current;
    const activeBase = apiBaseRef.current;
    const wasLive = modeRef.current === 'live';

    clearLocalSession();

    if (wasLive && (activeToken || activeRefresh)) {
      try {
        const logoutClient = new AdminApiClient({
          baseUrl: activeBase,
          getAuthCredential: () => activeToken,
          fetchImpl,
        });
        void logoutClient.logout(activeRefresh ?? undefined).catch(() => undefined);
      } catch {
        // Best-effort server logout must never block local sign-out.
      }
    }
  }, [clearLocalSession, fetchImpl]);

  const handleRefreshSession = useCallback(async (): Promise<string | null> => {
    const currentRefresh = refreshTokenRef.current;
    if (!currentRefresh) return null;
    const epoch = sessionEpochRef.current;
    try {
      const refreshClient = new AdminApiClient({
        baseUrl: apiBaseRef.current,
        getAuthCredential: () => null,
        fetchImpl,
      });
      const res = await refreshClient.refreshSession(currentRefresh);
      if (epoch !== sessionEpochRef.current) return null;
      credentialRef.current = res.accessToken;
      if (res.refreshToken) {
        refreshTokenRef.current = res.refreshToken;
      }
      setCredential(res.accessToken);
      if (typeof window !== 'undefined') {
        window.sessionStorage.setItem(STORAGE_CREDENTIAL_KEY, res.accessToken);
      }
      return res.accessToken;
    } catch {
      return null;
    }
  }, [fetchImpl]);

  const handleUnauthorized = useCallback(() => {
    const wasLive = modeRef.current === 'live';
    clearLocalSession();
    if (wasLive) {
      pushToast({
        id: 'admin-session-expired',
        kind: 'warning',
        title: 'Session expired',
        description: 'Your sign-in session ended. Sign in again to continue.',
      });
    }
  }, [clearLocalSession, pushToast]);

  const liveClient = useMemo(
    () =>
      new AdminApiClient({
        baseUrl: apiBase,
        getAuthCredential: () => credentialRef.current,
        fetchImpl,
        onRefreshSession: handleRefreshSession,
        onUnauthorized: handleUnauthorized,
      }),
    [apiBase, fetchImpl, handleRefreshSession, handleUnauthorized],
  );

  const client: AdminDataSource = useMemo(() => {
    if (dataSourceOverride) return dataSourceOverride;
    if (mode === 'preview') return sampleStoreRef.current!;
    return liveClient;
  }, [dataSourceOverride, liveClient, mode]);

  useEffect(() => {
    let cancelled = false;
    const epoch = sessionEpochRef.current;

    if (initialMode === 'preview') {
      void client
        .getMe()
        .then((me) => {
          if (!cancelled && epoch === sessionEpochRef.current) {
            setAdminUser(me);
          }
        })
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }

    if (credential && mode === 'signed_out') {
      void liveClient
        .getMe()
        .then((me) => {
          if (cancelled || epoch !== sessionEpochRef.current) return;
          const verified = assertAdminProfile(me);
          setAdminUser(verified);
          setMode('live');
        })
        .catch(() => {
          if (cancelled || epoch !== sessionEpochRef.current) return;
          credentialRef.current = null;
          setCredential(null);
          if (typeof window !== 'undefined') {
            window.sessionStorage.removeItem(STORAGE_CREDENTIAL_KEY);
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [client, credential, initialMode, liveClient, mode]);

  const commitLiveSession = useCallback(
    (
      accessToken: string,
      targetBase: string,
      me: AdminMeResponse,
      refreshToken?: string,
    ) => {
      sessionEpochRef.current += 1;
      credentialRef.current = accessToken;
      refreshTokenRef.current = refreshToken ?? null;
      apiBaseRef.current = targetBase;
      setCredential(accessToken);
      setApiBase(targetBase);
      setAdminUser(me);
      setMode('live');
      setLastRefreshedAt(new Date().toISOString());
      if (typeof window !== 'undefined') {
        window.sessionStorage.setItem(STORAGE_CREDENTIAL_KEY, accessToken);
        if (targetBase) {
          window.sessionStorage.setItem(STORAGE_API_BASE_KEY, targetBase);
        } else {
          window.sessionStorage.removeItem(STORAGE_API_BASE_KEY);
        }
      }
    },
    [],
  );

  const signInWithPassword = useCallback(
    async (email: string, password: string, customApiBase?: string) => {
      const targetBase = validateAdminApiBase(customApiBase ?? apiBase);
      const tempClient = new AdminApiClient({
        baseUrl: targetBase,
        getAuthCredential: () => null,
        fetchImpl,
      });
      const loginRes = await tempClient.login(email.trim(), password);
      const authedClient = new AdminApiClient({
        baseUrl: targetBase,
        getAuthCredential: () => loginRes.accessToken,
        fetchImpl,
      });
      const me = assertAdminProfile(await authedClient.getMe());
      commitLiveSession(loginRes.accessToken, targetBase, me, loginRes.refreshToken);
    },
    [apiBase, commitLiveSession, fetchImpl],
  );

  const signInWithCredential = useCallback(
    async (rawCredential: string, customApiBase?: string) => {
      const trimmed = rawCredential.trim();
      const targetBase = validateAdminApiBase(customApiBase ?? apiBase);
      const authedClient = new AdminApiClient({
        baseUrl: targetBase,
        getAuthCredential: () => trimmed,
        fetchImpl,
      });
      const me = assertAdminProfile(await authedClient.getMe());
      commitLiveSession(trimmed, targetBase, me);
    },
    [apiBase, commitLiveSession, fetchImpl],
  );

  const enterPreviewMode = useCallback(async () => {
    sessionEpochRef.current += 1;
    const epoch = sessionEpochRef.current;
    const me = await sampleStoreRef.current!.getMe();
    if (epoch !== sessionEpochRef.current) return;
    setAdminUser(me);
    setMode('preview');
    setLastRefreshedAt(new Date().toISOString());
  }, []);

  const triggerRefresh = useCallback(() => {
    setRefreshNonce((n) => n + 1);
    setLastRefreshedAt(new Date().toISOString());
  }, []);

  const value = useMemo<AdminContextValue>(
    () => ({
      mode,
      apiBase,
      adminUser,
      client,
      theme,
      themePreference,
      setThemePreference,
      toggleTheme,
      signInWithPassword,
      signInWithCredential,
      enterPreviewMode,
      signOut,
      refreshNonce,
      lastRefreshedAt,
      triggerRefresh,
    }),
    [
      adminUser,
      apiBase,
      client,
      enterPreviewMode,
      lastRefreshedAt,
      mode,
      refreshNonce,
      setThemePreference,
      signInWithCredential,
      signInWithPassword,
      signOut,
      theme,
      themePreference,
      toggleTheme,
      triggerRefresh,
    ],
  );

  return <AdminContext.Provider value={value}>{children}</AdminContext.Provider>;
}

export function useAdmin(): AdminContextValue {
  const ctx = useContext(AdminContext);
  if (!ctx) {
    throw new Error('useAdmin must be used inside AdminProvider');
  }
  return ctx;
}
