import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  CloudSessionManager,
  extractAndScrubOAuthCallback,
  getSameOriginCloudCandidate,
  mapOAuthErrorToUserMessage,
  probeSameOriginCloudBaseUrl,
  resolveHostedCloudBaseUrl,
  saveStoredCloudBaseUrl,
  type CloudAuthProvidersResponse,
  type CloudAuthUser,
  type CloudSyncStatusSnapshot,
  type HostRuntime,
  type OAuthCallbackExtraction,
  type OAuthProviderId,
} from '../bridge-client';
import {
  deriveProfileInitials,
  useUserProfile,
  type ProfileProvider,
  type UserProfile,
} from './useWorkspaceStorage';

const OAUTH_PENDING_PROVIDER_KEY = 'keyleaf:oauth_pending_provider:v1';

const DEFAULT_SYNC_STATUS: CloudSyncStatusSnapshot = {
  status: 'local',
  pendingCount: 0,
  lastSyncedAt: null,
  lastError: null,
};

export interface CloudSessionController {
  readonly profile: UserProfile;
  readonly saveProfile: (next: UserProfile) => void;
  readonly signOutToGuest: () => void;
  readonly isCloudConfigured: boolean;
  readonly cloudBaseUrl: string | null;
  readonly isAuthenticated: boolean;
  readonly authBootstrapping: boolean;
  readonly requiresAuthGate: boolean;
  readonly authLoading: boolean;
  readonly providers: CloudAuthProvidersResponse | null;
  readonly providersLoading: boolean;
  readonly syncStatus: CloudSyncStatusSnapshot;
  readonly oauthError: string | null;
  readonly clearOAuthError: () => void;
  readonly signInWithPassword: (email: string, password: string) => Promise<UserProfile>;
  readonly registerWithPassword: (
    email: string,
    password: string,
    displayName?: string,
  ) => Promise<UserProfile>;
  readonly startOAuthSignIn: (provider: OAuthProviderId) => void;
  readonly signOut: () => Promise<void>;
  readonly setCloudBaseUrl: (nextUrl: string | null) => void;
  readonly syncNow: () => Promise<void>;
  readonly refreshProviders: () => Promise<void>;
}

export const CloudSessionContext = createContext<CloudSessionController | null>(null);

export function useOptionalCloudSession(): CloudSessionController | null {
  return useContext(CloudSessionContext);
}

function readPendingOAuthProvider(): OAuthProviderId {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const raw = window.sessionStorage.getItem(OAUTH_PENDING_PROVIDER_KEY);
      window.sessionStorage.removeItem(OAUTH_PENDING_PROVIDER_KEY);
      if (raw === 'google' || raw === 'facebook' || raw === 'github') {
        return raw;
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return 'google';
}

function writePendingOAuthProvider(provider: OAuthProviderId): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(OAUTH_PENDING_PROVIDER_KEY, provider);
    }
  } catch {
    // Ignore storage access errors
  }
}

function mapCloudUserToProfile(
  user: CloudAuthUser,
  provider: Exclude<ProfileProvider, 'guest'>,
): UserProfile {
  const displayName =
    user.displayName.trim() || user.email.split('@')[0] || 'Keyleaf Learner';
  return {
    name: displayName,
    email: user.email,
    initials: deriveProfileInitials(displayName, user.email),
    plan: 'Academic',
    provider,
    signedInAt: Date.now(),
  };
}

export function useCloudSession(runtime: HostRuntime): CloudSessionController {
  const { profile, saveProfile, signOutToGuest: localSignOutToGuest } = useUserProfile();

  const initialCloudUrlRef = useRef<string | null | undefined>(undefined);
  if (initialCloudUrlRef.current === undefined) {
    initialCloudUrlRef.current = runtime.getCloudBaseUrl?.() ?? resolveHostedCloudBaseUrl();
  }
  const willProbeSameOriginRef = useRef<boolean>(
    !initialCloudUrlRef.current && getSameOriginCloudCandidate() !== null,
  );

  const [cloudBaseUrl, setCloudBaseUrlState] = useState<string | null>(
    () => initialCloudUrlRef.current ?? null,
  );
  const [providers, setProviders] = useState<CloudAuthProvidersResponse | null>(null);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [authBootstrapping, setAuthBootstrapping] = useState<boolean>(
    () => Boolean(initialCloudUrlRef.current || willProbeSameOriginRef.current),
  );
  const [authLoading, setAuthLoading] = useState(false);
  const [oauthError, setOAuthError] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<CloudSyncStatusSnapshot>(
    () => runtime.getCloudSyncStatus?.() ?? DEFAULT_SYNC_STATUS,
  );

  // Capture any OAuth callback params immediately on mount so the URL is scrubbed at once.
  const pendingOAuthCallbackRef = useRef<OAuthCallbackExtraction | null>(null);
  const oauthConsumedRef = useRef(false);
  if (!oauthConsumedRef.current) {
    oauthConsumedRef.current = true;
    const extracted = extractAndScrubOAuthCallback();
    if (extracted.code || extracted.error) {
      pendingOAuthCallbackRef.current = extracted;
    }
  }

  const localSignOutRef = useRef(localSignOutToGuest);
  localSignOutRef.current = localSignOutToGuest;

  const managerRef = useRef<CloudSessionManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = new CloudSessionManager({
      baseUrl: cloudBaseUrl,
      onSessionExpired: (message) => {
        setOAuthError(message);
        setIsAuthenticated(false);
        localSignOutRef.current();
      },
    });
  }

  useEffect(() => {
    const manager = managerRef.current;
    if (!manager) return;
    manager.attach();
    const unsub = manager.subscribe(() => {
      const snapshot = manager.getSnapshot();
      const authed = snapshot.authenticated && Boolean(snapshot.user);
      setIsAuthenticated(authed);
      if (authed && snapshot.user) {
        saveProfile(mapCloudUserToProfile(snapshot.user, snapshot.provider ?? 'email'));
        void runtime.notifyCloudAuthChanged?.(true, snapshot.user.id);
      } else {
        void runtime.notifyCloudAuthChanged?.(false, null);
      }
    });
    return () => {
      unsub();
      manager.dispose();
    };
  }, [runtime, saveProfile]);

  // Observe sync status updates from HostRuntime
  useEffect(() => {
    if (!runtime.observeCloudSyncStatus || !runtime.getCloudSyncStatus) return;
    setSyncStatus(runtime.getCloudSyncStatus());
    return runtime.observeCloudSyncStatus(() => {
      setSyncStatus(runtime.getCloudSyncStatus?.() ?? DEFAULT_SYNC_STATUS);
    });
  }, [runtime]);

  // Lock back to sign-in immediately if sync hits 401 AUTH_REQUIRED (e.g. revoked session)
  useEffect(() => {
    if (!runtime.observeCloudAuthUnauthorized) return;
    return runtime.observeCloudAuthUnauthorized(() => {
      void managerRef.current?.handleUnauthorized();
    });
  }, [runtime]);

  // Quietly detect a same-origin Keyleaf Server when no explicit cloud address is configured.
  useEffect(() => {
    if (cloudBaseUrl) return;
    if (!willProbeSameOriginRef.current) {
      setAuthBootstrapping(false);
      return;
    }
    let cancelled = false;
    void probeSameOriginCloudBaseUrl().then((detected) => {
      if (cancelled) return;
      willProbeSameOriginRef.current = false;
      if (!detected) {
        setAuthBootstrapping(false);
        return;
      }
      runtime.setCloudBaseUrl?.(detected);
      managerRef.current?.setBaseUrl(detected);
      setCloudBaseUrlState(detected);
    });
    return () => {
      cancelled = true;
    };
  }, [cloudBaseUrl, runtime]);

  const refreshProviders = useCallback(async () => {
    const manager = managerRef.current;
    if (!manager || !cloudBaseUrl) {
      setProviders(null);
      return;
    }
    setProvidersLoading(true);
    try {
      const next = await manager.getProviders();
      setProviders(next);
    } catch {
      // Keep previous providers state if offline
    } finally {
      setProvidersLoading(false);
    }
  }, [cloudBaseUrl]);

  // Boot restore / OAuth callback exchange & provider discovery whenever cloudBaseUrl is active.
  useEffect(() => {
    const manager = managerRef.current;
    if (!manager) return;

    manager.setBaseUrl(cloudBaseUrl);
    if (!cloudBaseUrl) {
      setProviders(null);
      setIsAuthenticated(false);
      if (!willProbeSameOriginRef.current) {
        setAuthBootstrapping(false);
      }
      return;
    }

    let cancelled = false;
    void refreshProviders();

    const finishBoot = () => {
      if (!cancelled) {
        setAuthBootstrapping(false);
      }
    };

    const pendingOAuth = pendingOAuthCallbackRef.current;
    if (pendingOAuth) {
      pendingOAuthCallbackRef.current = null;
      if (pendingOAuth.error) {
        setOAuthError(mapOAuthErrorToUserMessage(pendingOAuth.error));
        finishBoot();
      } else if (pendingOAuth.code) {
        const provider = pendingOAuth.provider ?? readPendingOAuthProvider();
        setAuthLoading(true);
        void manager
          .completeOAuthCodeExchange(pendingOAuth.code, provider)
          .then(async (session) => {
            if (cancelled) return;
            await runtime.notifyCloudAuthChanged?.(true, session.user.id);
          })
          .catch((err: unknown) => {
            if (cancelled) return;
            const msg =
              err instanceof Error && err.message.trim().length > 0
                ? err.message
                : 'Could not finish social sign-in. Please try again.';
            setOAuthError(msg);
          })
          .finally(() => {
            if (!cancelled) {
              setAuthLoading(false);
              setAuthBootstrapping(false);
            }
          });
      } else {
        finishBoot();
      }
    } else if (manager.hasStoredRefreshSession()) {
      void manager
        .restoreSession()
        .then(async (restored) => {
          if (cancelled) return;
          if (!restored) {
            setIsAuthenticated(false);
            return;
          }
          const snap = manager.getSnapshot();
          if (snap.authenticated && snap.user) {
            setIsAuthenticated(true);
            saveProfile(mapCloudUserToProfile(snap.user, snap.provider ?? 'email'));
            await runtime.notifyCloudAuthChanged?.(true, snap.user.id);
          }
        })
        .finally(finishBoot);
    } else {
      const snap = manager.getSnapshot();
      setIsAuthenticated(snap.authenticated && Boolean(snap.user));
      finishBoot();
    }

    return () => {
      cancelled = true;
    };
  }, [cloudBaseUrl, refreshProviders, runtime, saveProfile]);

  const signInWithPassword = useCallback(
    async (email: string, password: string): Promise<UserProfile> => {
      const manager = managerRef.current;
      if (!manager || !cloudBaseUrl) {
        throw new Error('Keyleaf Server is not configured yet.');
      }
      setAuthLoading(true);
      setOAuthError(null);
      try {
        const result = await manager.signInWithPassword(email, password);
        const nextProfile = mapCloudUserToProfile(result.user, 'email');
        saveProfile(nextProfile);
        try {
          await runtime.notifyCloudAuthChanged?.(true, result.user.id);
        } catch {
          // Non-fatal: sync coordinator reports offline/retry state without blocking sign-in.
        }
        return nextProfile;
      } finally {
        setAuthLoading(false);
      }
    },
    [cloudBaseUrl, runtime, saveProfile],
  );

  const registerWithPassword = useCallback(
    async (
      email: string,
      password: string,
      displayName?: string,
    ): Promise<UserProfile> => {
      const manager = managerRef.current;
      if (!manager || !cloudBaseUrl) {
        throw new Error('Keyleaf Server is not configured yet.');
      }
      setAuthLoading(true);
      setOAuthError(null);
      try {
        const result = await manager.registerWithPassword({ email, password, displayName });
        const nextProfile = mapCloudUserToProfile(result.user, 'email');
        saveProfile(nextProfile);
        try {
          await runtime.notifyCloudAuthChanged?.(true, result.user.id);
        } catch {
          // Non-fatal: sync coordinator reports offline/retry state without blocking sign-up.
        }
        return nextProfile;
      } finally {
        setAuthLoading(false);
      }
    },
    [cloudBaseUrl, runtime, saveProfile],
  );

  const startOAuthSignIn = useCallback(
    (provider: OAuthProviderId) => {
      const manager = managerRef.current;
      if (!manager || !cloudBaseUrl || typeof window === 'undefined') {
        return;
      }
      writePendingOAuthProvider(provider);
      const returnTo = `${window.location.origin}${window.location.pathname}`;
      const startUrl = manager.buildOAuthStartUrl(provider, returnTo);
      window.location.assign(startUrl);
    },
    [cloudBaseUrl],
  );

  const signOut = useCallback(async () => {
    const manager = managerRef.current;
    if (manager) {
      await manager.signOut();
    }
    await runtime.notifyCloudAuthChanged?.(false, null);
    localSignOutToGuest();
  }, [localSignOutToGuest, runtime]);

  const signOutToGuest = useCallback(() => {
    void signOut();
  }, [signOut]);

  const setCloudBaseUrl = useCallback(
    (nextUrl: string | null) => {
      const trimmed = nextUrl?.trim() ?? '';
      if (trimmed.length === 0) {
        saveStoredCloudBaseUrl(null);
      } else {
        saveStoredCloudBaseUrl(trimmed);
      }
      const nextResolved = resolveHostedCloudBaseUrl(trimmed.length > 0 ? trimmed : undefined);
      managerRef.current?.setBaseUrl(nextResolved);
      runtime.setCloudBaseUrl?.(nextResolved);
      void runtime.notifyCloudAuthChanged?.(false, null);
      if (isAuthenticated) {
        localSignOutToGuest();
      }
      setIsAuthenticated(false);
      setOAuthError(null);
      setCloudBaseUrlState(nextResolved);
    },
    [isAuthenticated, localSignOutToGuest, runtime],
  );

  const syncNow = useCallback(async () => {
    await runtime.triggerCloudSync?.();
  }, [runtime]);

  const clearOAuthError = useCallback(() => {
    setOAuthError(null);
  }, []);

  const requiresAuthGate = Boolean(cloudBaseUrl) && !isAuthenticated;

  return useMemo<CloudSessionController>(
    () => ({
      profile,
      saveProfile,
      signOutToGuest,
      isCloudConfigured: Boolean(cloudBaseUrl),
      cloudBaseUrl,
      isAuthenticated,
      authBootstrapping,
      requiresAuthGate,
      authLoading,
      providers,
      providersLoading,
      syncStatus,
      oauthError,
      clearOAuthError,
      signInWithPassword,
      registerWithPassword,
      startOAuthSignIn,
      signOut,
      setCloudBaseUrl,
      syncNow,
      refreshProviders,
    }),
    [
      profile,
      saveProfile,
      signOutToGuest,
      cloudBaseUrl,
      isAuthenticated,
      authBootstrapping,
      requiresAuthGate,
      authLoading,
      providers,
      providersLoading,
      syncStatus,
      oauthError,
      clearOAuthError,
      signInWithPassword,
      registerWithPassword,
      startOAuthSignIn,
      signOut,
      setCloudBaseUrl,
      syncNow,
      refreshProviders,
    ],
  );
}
