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
import { AdminApiClient, type AdminDataSource } from './adminApiClient';
import { SampleAdminDataStore } from './sampleDataStore';
import type { AdminMeResponse } from './types';

export type AdminSessionMode = 'signed_out' | 'live' | 'preview';

export interface AdminContextValue {
  mode: AdminSessionMode;
  apiBase: string;
  adminUser: AdminMeResponse | null;
  client: AdminDataSource;
  theme: 'light' | 'dark';
  toggleTheme: () => void;
  signInWithPassword: (email: string, password: string, customApiBase?: string) => Promise<void>;
  signInWithCredential: (credential: string, customApiBase?: string) => Promise<void>;
  enterPreviewMode: () => Promise<void>;
  signOut: () => void;
  refreshNonce: number;
  lastRefreshedAt: string;
  triggerRefresh: () => void;
}

const STORAGE_CREDENTIAL_KEY = 'keyleaf_admin_session_credential';
const STORAGE_API_BASE_KEY = 'keyleaf_admin_api_base';
const STORAGE_THEME_KEY = 'keyleaf_admin_theme';

function getDefaultApiBase(): string {
  const fromEnv = (import.meta.env?.VITE_ADMIN_API_BASE as string | undefined) ?? '';
  return fromEnv.trim().replace(/\/+$/, '');
}

const AdminContext = createContext<AdminContextValue | null>(null);

export interface AdminProviderProps {
  children: ReactNode;
  initialMode?: AdminSessionMode;
  dataSourceOverride?: AdminDataSource;
}

export function AdminProvider({
  children,
  initialMode,
  dataSourceOverride,
}: AdminProviderProps) {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light';
    const stored = window.localStorage.getItem(STORAGE_THEME_KEY);
    if (stored === 'dark' || stored === 'light') return stored;
    return 'light';
  });

  const [apiBase, setApiBase] = useState<string>(() => {
    if (typeof window === 'undefined') return getDefaultApiBase();
    return window.sessionStorage.getItem(STORAGE_API_BASE_KEY) ?? getDefaultApiBase();
  });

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

  const sampleStoreRef = useRef<SampleAdminDataStore | null>(null);
  if (!sampleStoreRef.current) {
    sampleStoreRef.current = new SampleAdminDataStore();
  }

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
    }
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(STORAGE_THEME_KEY, theme);
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  }, []);

  const liveClient = useMemo(
    () =>
      new AdminApiClient({
        baseUrl: apiBase,
        getAuthCredential: () => credentialRef.current,
      }),
    [apiBase],
  );

  const client: AdminDataSource = useMemo(() => {
    if (dataSourceOverride) return dataSourceOverride;
    if (mode === 'preview') return sampleStoreRef.current!;
    return liveClient;
  }, [dataSourceOverride, liveClient, mode]);

  useEffect(() => {
    if (initialMode === 'preview') {
      void client.getMe().then((me) => setAdminUser(me));
      return;
    }
    if (credential && mode === 'signed_out') {
      void liveClient
        .getMe()
        .then((me) => {
          setAdminUser(me);
          setMode('live');
        })
        .catch(() => {
          setCredential(null);
          if (typeof window !== 'undefined') {
            window.sessionStorage.removeItem(STORAGE_CREDENTIAL_KEY);
          }
        });
    }
  }, [client, credential, initialMode, liveClient, mode]);

  const signInWithPassword = useCallback(
    async (email: string, password: string, customApiBase?: string) => {
      const targetBase = (customApiBase ?? apiBase).trim().replace(/\/+$/, '');
      const tempClient = new AdminApiClient({
        baseUrl: targetBase,
        getAuthCredential: () => null,
      });
      const loginRes = await tempClient.login(email.trim(), password);
      const authedClient = new AdminApiClient({
        baseUrl: targetBase,
        getAuthCredential: () => loginRes.accessToken,
      });
      const me = await authedClient.getMe();
      credentialRef.current = loginRes.accessToken;
      setCredential(loginRes.accessToken);
      setApiBase(targetBase);
      setAdminUser(me);
      setMode('live');
      setLastRefreshedAt(new Date().toISOString());
      if (typeof window !== 'undefined') {
        window.sessionStorage.setItem(STORAGE_CREDENTIAL_KEY, loginRes.accessToken);
        window.sessionStorage.setItem(STORAGE_API_BASE_KEY, targetBase);
      }
    },
    [apiBase],
  );

  const signInWithCredential = useCallback(
    async (rawCredential: string, customApiBase?: string) => {
      const trimmed = rawCredential.trim();
      const targetBase = (customApiBase ?? apiBase).trim().replace(/\/+$/, '');
      const authedClient = new AdminApiClient({
        baseUrl: targetBase,
        getAuthCredential: () => trimmed,
      });
      const me = await authedClient.getMe();
      credentialRef.current = trimmed;
      setCredential(trimmed);
      setApiBase(targetBase);
      setAdminUser(me);
      setMode('live');
      setLastRefreshedAt(new Date().toISOString());
      if (typeof window !== 'undefined') {
        window.sessionStorage.setItem(STORAGE_CREDENTIAL_KEY, trimmed);
        window.sessionStorage.setItem(STORAGE_API_BASE_KEY, targetBase);
      }
    },
    [apiBase],
  );

  const enterPreviewMode = useCallback(async () => {
    const me = await sampleStoreRef.current!.getMe();
    setAdminUser(me);
    setMode('preview');
    setLastRefreshedAt(new Date().toISOString());
  }, []);

  const signOut = useCallback(() => {
    credentialRef.current = null;
    setCredential(null);
    setAdminUser(null);
    setMode('signed_out');
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem(STORAGE_CREDENTIAL_KEY);
    }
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
      signInWithCredential,
      signInWithPassword,
      signOut,
      theme,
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
