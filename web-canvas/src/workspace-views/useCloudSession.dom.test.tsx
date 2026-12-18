// @vitest-environment happy-dom
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const sameOriginTestHooks = vi.hoisted(() => ({
  candidate: null as string | null,
  probe: null as (() => Promise<string | null>) | null,
}));

vi.mock('../bridge-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../bridge-client')>();
  return {
    ...actual,
    getSameOriginCloudCandidate: (
      ...args: Parameters<typeof actual.getSameOriginCloudCandidate>
    ) => sameOriginTestHooks.candidate ?? actual.getSameOriginCloudCandidate(...args),
    probeSameOriginCloudBaseUrl: (
      ...args: Parameters<typeof actual.probeSameOriginCloudBaseUrl>
    ) =>
      sameOriginTestHooks.probe
        ? sameOriginTestHooks.probe()
        : actual.probeSameOriginCloudBaseUrl(...args),
  };
});

import {
  CLOUD_AUTH_USER_MESSAGES,
  CLOUD_SESSION_STORAGE_KEY,
  DEFAULT_AI_MODEL,
  setCloudAuthTokenProvider,
  type AppSettings,
  type CloudAuthProvidersResponse,
  type CloudModelCatalog,
  type HostCapabilities,
  type HostRuntime,
} from '../bridge-client';
import {
  I18nProvider,
  LANDING_LANGUAGE_STORAGE_KEY,
  LANGUAGE_STORAGE_KEY,
} from '../i18n';
import { ToastProvider } from '../ui-primitives';
import { AccountStatusButton } from './AccountStatusButton';
import { CloudAuthGate } from './CloudAuthGate';
import { SettingsDialog } from './SettingsDialog';
import {
  CloudSessionContext,
  useCloudSession,
  type CloudSessionController,
} from './useCloudSession';
import { GUEST_USER_PROFILE, type UserProfile } from './useWorkspaceStorage';
import { WelcomeSignInView } from './WelcomeSignInView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function unmountCurrent() {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
}

afterEach(() => {
  unmountCurrent();
  sameOriginTestHooks.candidate = null;
  sameOriginTestHooks.probe = null;
  setCloudAuthTokenProvider(null);
  window.localStorage.removeItem(CLOUD_SESSION_STORAGE_KEY);
  window.sessionStorage.removeItem(CLOUD_SESSION_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function mount(node: React.ReactNode) {
  unmountCurrent();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<ToastProvider>{node}</ToastProvider>);
  });
  return container;
}

function makeMockCloudSession(
  overrides: Partial<CloudSessionController> = {},
): CloudSessionController {
  const defaultProviders: CloudAuthProvidersResponse = {
    emailPassword: true,
    registrationEnabled: true,
    providers: {
      google: { enabled: false, displayName: 'Google' },
      facebook: { enabled: false, displayName: 'Facebook' },
      github: { enabled: false, displayName: 'GitHub' },
    },
  };
  const isCloudConfigured = overrides.isCloudConfigured ?? true;
  const isAuthenticated = overrides.isAuthenticated ?? false;
  return {
    profile: GUEST_USER_PROFILE,
    saveProfile: vi.fn(),
    signOutToGuest: vi.fn(),
    isCloudConfigured,
    cloudBaseUrl: isCloudConfigured ? 'https://api.keyleaf.dev' : null,
    isAuthenticated,
    authBootstrapping: false,
    requiresAuthGate: isCloudConfigured && !isAuthenticated,
    authLoading: false,
    providers: defaultProviders,
    providersLoading: false,
    syncStatus: { status: 'local', pendingCount: 0, lastSyncedAt: null, lastError: null },
    oauthError: null,
    clearOAuthError: vi.fn(),
    signInWithPassword: vi.fn(),
    registerWithPassword: vi.fn(),
    startOAuthSignIn: vi.fn(),
    signOut: vi.fn(async () => undefined),
    setCloudBaseUrl: vi.fn(),
    syncNow: vi.fn(async () => undefined),
    refreshProviders: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe('Cloud Auth UI (WelcomeSignInView, AccountStatusButton, SettingsDialog)', () => {
  it('hides unconfigured OAuth buttons in cloud mode and omits unconfigured OAuth & bottom brand boilerplate', () => {
    const cloud = makeMockCloudSession();
    const el = mount(
      <WelcomeSignInView
        isCompact={false}
        theme="light"
        currentProfile={GUEST_USER_PROFILE}
        cloudAuth={cloud}
        onCompleteAuth={vi.fn()}
        onContinueGuest={vi.fn()}
        onToggleTheme={vi.fn()}
      />,
    );

    expect(el.querySelector('[data-testid="welcome-oauth-providers"]')).toBeNull();
    expect(el.querySelector('[data-testid="welcome-oauth-google"]')).toBeNull();
    expect(el.querySelector('[data-testid="welcome-oauth-unconfigured-note"]')).toBeNull();
    expect(el.textContent).not.toContain('Email and password sign-in is active.');
    expect(el.textContent).not.toContain('Keyleaf Academic Studio');
    expect(el.textContent).not.toContain('Local-first & private');
    // Mandatory cloud auth gate hides guest bypass and Back escape button
    expect(el.textContent).not.toContain('Continue without an account');
    expect(el.querySelector('button[aria-label="Back to workspace"]')).toBeNull();
  });

  it('auto-detects browser language, supports AuthLanguageMenu keyboard/pointer flows, re-translates active errors, and syncs cross-tab storage', () => {
    window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    window.localStorage.removeItem(LANDING_LANGUAGE_STORAGE_KEY);
    const origLanguages = Object.getOwnPropertyDescriptor(window.navigator, 'languages');
    const origLanguage = Object.getOwnPropertyDescriptor(window.navigator, 'language');
    Object.defineProperty(window.navigator, 'languages', {
      configurable: true,
      get: () => ['vi-VN', 'en-US'],
    });
    Object.defineProperty(window.navigator, 'language', {
      configurable: true,
      get: () => 'vi-VN',
    });

    try {
      // 1. CloudAuthGate bootstrapping state renders localized Vietnamese copy
      const bootCloud = makeMockCloudSession({
        authBootstrapping: true,
        requiresAuthGate: true,
      });
      const bootEl = mount(
        <I18nProvider>
          <CloudSessionContext.Provider value={bootCloud}>
            <CloudAuthGate
              isCompact={false}
              theme="light"
              onCompleteAuth={vi.fn()}
              onToggleTheme={vi.fn()}
            >
              <div>Hidden</div>
            </CloudAuthGate>
          </CloudSessionContext.Provider>
        </I18nProvider>,
      );
      expect(bootEl.textContent).toContain('Đang kết nối với Keyleaf...');

      // 2. WelcomeSignInView renders in Vietnamese, re-translates an active inline error, and supports WAI-ARIA keyboard menu controls
      const cloud = makeMockCloudSession();
      const el = mount(
        <I18nProvider>
          <WelcomeSignInView
            isCompact={false}
            theme="light"
            currentProfile={GUEST_USER_PROFILE}
            cloudAuth={cloud}
            onCompleteAuth={vi.fn()}
            onContinueGuest={vi.fn()}
            onToggleTheme={vi.fn()}
          />
        </I18nProvider>,
      );

      expect(el.textContent).toContain('Chào mừng trở lại');
      expect(el.textContent).toContain('Đăng nhập Keyleaf');

      // Trigger invalid email validation error in Vietnamese
      const form = el.querySelector('form') as HTMLFormElement;
      act(() => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(el.querySelector('[role="alert"]')?.textContent).toContain('email hợp lệ');

      // Open via ArrowDown, cycle with ArrowDown to EN, close with Escape and confirm focus returns to trigger
      const trigger = el.querySelector<HTMLButtonElement>('[data-testid="auth-language-trigger"]')!;
      act(() => {
        trigger.focus();
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      });
      expect(el.querySelector('[data-testid="auth-language-popover"]')).not.toBeNull();
      const menu = el.querySelector<HTMLDivElement>('[data-testid="auth-language-popover"]')!;
      act(() => {
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      });
      expect(document.activeElement).toBe(
        el.querySelector('[data-testid="auth-language-option-en"]'),
      );
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(el.querySelector('[data-testid="auth-language-popover"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Open via click, dismiss via Tab
      act(() => {
        trigger.click();
      });
      expect(el.querySelector('[data-testid="auth-language-popover"]')).not.toBeNull();
      act(() => {
        el.querySelector('[data-testid="auth-language-popover"]')!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }),
        );
      });
      expect(el.querySelector('[data-testid="auth-language-popover"]')).toBeNull();

      // Open via click, select English -> copy AND active validation alert re-translate immediately
      act(() => {
        trigger.click();
      });
      act(() => {
        el.querySelector<HTMLButtonElement>('[data-testid="auth-language-option-en"]')!.click();
      });
      expect(el.textContent).toContain('Welcome back');
      expect(el.textContent).toContain('Sign in to Keyleaf');
      expect(el.querySelector('[role="alert"]')?.textContent).toContain('valid email');
      expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('en');
      expect(window.localStorage.getItem(LANDING_LANGUAGE_STORAGE_KEY)).toBe('en');

      // Cross-tab storage sync ignores invalid values and wrong storageArea, accepts valid landing key
      act(() => {
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: LANDING_LANGUAGE_STORAGE_KEY,
            newValue: 'fr',
            storageArea: window.localStorage,
          }),
        );
      });
      expect(el.textContent).toContain('Welcome back');

      act(() => {
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: LANDING_LANGUAGE_STORAGE_KEY,
            newValue: 'vi',
            storageArea: window.sessionStorage,
          }),
        );
      });
      expect(el.textContent).toContain('Welcome back');

      act(() => {
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: LANDING_LANGUAGE_STORAGE_KEY,
            newValue: 'vi',
            storageArea: window.localStorage,
          }),
        );
      });
      expect(el.textContent).toContain('Chào mừng trở lại');
      expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('vi');
    } finally {
      window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
      window.localStorage.removeItem(LANDING_LANGUAGE_STORAGE_KEY);
      if (origLanguages) {
        Object.defineProperty(window.navigator, 'languages', origLanguages);
      } else {
        delete (window.navigator as unknown as Record<string, unknown>).languages;
      }
      if (origLanguage) {
        Object.defineProperty(window.navigator, 'language', origLanguage);
      } else {
        delete (window.navigator as unknown as Record<string, unknown>).language;
      }
    }
  });

  it('keeps guest entry available in offline mode (cloudAuth omitted / unconfigured)', () => {
    const el = mount(
      <WelcomeSignInView
        isCompact={false}
        theme="light"
        currentProfile={GUEST_USER_PROFILE}
        onCompleteAuth={vi.fn()}
        onContinueGuest={vi.fn()}
        onToggleTheme={vi.fn()}
      />,
    );

    expect(el.textContent).toContain('Continue without an account');
    expect(el.querySelector('button[aria-label="Back to workspace"]')).not.toBeNull();
  });

  it('enforces CloudAuthGate during boot loading, blocks unauthenticated cloud access, displays revocation message, and unlocks after sign-in', () => {
    const onCompleteAuth = vi.fn();
    const onToggleTheme = vi.fn();

    // 1. Bootstrapping holds calm loading state and NEVER flashes workspace children
    const bootCloud = makeMockCloudSession({
      authBootstrapping: true,
      requiresAuthGate: true,
    });
    const el = mount(
      <CloudSessionContext.Provider value={bootCloud}>
        <CloudAuthGate
          isCompact={false}
          theme="light"
          onCompleteAuth={onCompleteAuth}
          onToggleTheme={onToggleTheme}
        >
          <div data-testid="protected-workspace">Workspace Content</div>
        </CloudAuthGate>
      </CloudSessionContext.Provider>,
    );
    expect(el.querySelector('[data-view="auth-bootstrapping"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="protected-workspace"]')).toBeNull();

    // 2. Unauthenticated / revoked session locks back to mandatory sign-in with plain-language message
    const revokedCloud = makeMockCloudSession({
      authBootstrapping: false,
      requiresAuthGate: true,
      oauthError: CLOUD_AUTH_USER_MESSAGES.AUTH_REQUIRED,
    });
    act(() => {
      root!.render(
        <ToastProvider>
          <CloudSessionContext.Provider value={revokedCloud}>
            <CloudAuthGate
              isCompact={false}
              theme="light"
              onCompleteAuth={onCompleteAuth}
              onToggleTheme={onToggleTheme}
            >
              <div data-testid="protected-workspace">Workspace Content</div>
            </CloudAuthGate>
          </CloudSessionContext.Provider>
        </ToastProvider>,
      );
    });
    expect(el.querySelector('[data-view="auth-gate"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="protected-workspace"]')).toBeNull();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      CLOUD_AUTH_USER_MESSAGES.AUTH_REQUIRED,
    );
    expect(el.textContent).not.toContain('Continue without an account');

    // 3. Authenticated user unlocks workspace cleanly
    const authedCloud = makeMockCloudSession({
      isAuthenticated: true,
      authBootstrapping: false,
      requiresAuthGate: false,
    });
    act(() => {
      root!.render(
        <ToastProvider>
          <CloudSessionContext.Provider value={authedCloud}>
            <CloudAuthGate
              isCompact={false}
              theme="light"
              onCompleteAuth={onCompleteAuth}
              onToggleTheme={onToggleTheme}
            >
              <div data-testid="protected-workspace">Workspace Content</div>
            </CloudAuthGate>
          </CloudSessionContext.Provider>
        </ToastProvider>,
      );
    });
    expect(el.querySelector('[data-testid="protected-workspace"]')).not.toBeNull();
    expect(el.querySelector('[data-view="auth-gate"]')).toBeNull();

    // 4. Offline mode (isCloudConfigured: false) passes straight through to workspace
    const offlineCloud = makeMockCloudSession({
      isCloudConfigured: false,
      isAuthenticated: false,
      authBootstrapping: false,
      requiresAuthGate: false,
    });
    act(() => {
      root!.render(
        <ToastProvider>
          <CloudSessionContext.Provider value={offlineCloud}>
            <CloudAuthGate
              isCompact={false}
              theme="light"
              onCompleteAuth={onCompleteAuth}
              onToggleTheme={onToggleTheme}
            >
              <div data-testid="protected-workspace">Workspace Content</div>
            </CloudAuthGate>
          </CloudSessionContext.Provider>
        </ToastProvider>,
      );
    });
    expect(el.querySelector('[data-testid="protected-workspace"]')).not.toBeNull();
  });

  it('renders only enabled OAuth providers when server enables Google and GitHub', () => {
    const startOAuthSignIn = vi.fn();
    const cloud = makeMockCloudSession({
      startOAuthSignIn,
      providers: {
        emailPassword: true,
        registrationEnabled: true,
        providers: {
          google: { enabled: true, displayName: 'Google' },
          facebook: { enabled: false, displayName: 'Facebook' },
          github: { enabled: true, displayName: 'GitHub' },
        },
      },
    });
    const el = mount(
      <WelcomeSignInView
        isCompact={false}
        theme="light"
        currentProfile={GUEST_USER_PROFILE}
        cloudAuth={cloud}
        onCompleteAuth={vi.fn()}
        onContinueGuest={vi.fn()}
        onToggleTheme={vi.fn()}
      />,
    );

    const googleBtn = el.querySelector('[data-testid="welcome-oauth-google"]') as HTMLButtonElement | null;
    const githubBtn = el.querySelector('[data-testid="welcome-oauth-github"]') as HTMLButtonElement | null;
    const fbBtn = el.querySelector('[data-testid="welcome-oauth-facebook"]');
    expect(googleBtn).not.toBeNull();
    expect(githubBtn).not.toBeNull();
    expect(fbBtn).toBeNull();
    expect(el.querySelector('[data-testid="welcome-oauth-unconfigured-note"]')).toBeNull();

    act(() => {
      googleBtn!.click();
    });
    expect(startOAuthSignIn).toHaveBeenCalledWith('google');
  });

  it('never fabricates a local profile when cloud sign-in fails and shows alert instead', async () => {
    const onCompleteAuth = vi.fn();
    const signInWithPassword = vi
      .fn()
      .mockRejectedValue(new Error(CLOUD_AUTH_USER_MESSAGES.INVALID_CREDENTIALS));
    const cloud = makeMockCloudSession({ signInWithPassword });

    const el = mount(
      <WelcomeSignInView
        isCompact={false}
        theme="light"
        currentProfile={GUEST_USER_PROFILE}
        cloudAuth={cloud}
        onCompleteAuth={onCompleteAuth}
        onContinueGuest={vi.fn()}
        onToggleTheme={vi.fn()}
      />,
    );

    const emailInput = el.querySelector('#welcome-email-input') as HTMLInputElement;
    const passInput = el.querySelector('#welcome-password-input') as HTMLInputElement;
    const form = el.querySelector('form') as HTMLFormElement;

    act(() => {
      const nativeValueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      nativeValueSetter.call(emailInput, 'user@uni.edu');
      emailInput.dispatchEvent(new Event('input', { bubbles: true }));
      nativeValueSetter.call(passInput, 'wrongpass123');
      passInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(signInWithPassword).toHaveBeenCalledWith('user@uni.edu', 'wrongpass123');
    expect(onCompleteAuth).not.toHaveBeenCalled();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      CLOUD_AUTH_USER_MESSAGES.INVALID_CREDENTIALS,
    );
  });

  it('renders AccountStatusButton sign-in action for guests and sync popover for signed-in users', () => {
    const onOpenAccount = vi.fn();
    const el = mount(
      <AccountStatusButton
        userProfile={GUEST_USER_PROFILE}
        onOpenAccount={onOpenAccount}
      />,
    );
    const signInBtn = el.querySelector('[data-testid="account-sign-in-button"]') as HTMLButtonElement;
    expect(signInBtn).not.toBeNull();
    act(() => {
      signInBtn.click();
    });
    expect(onOpenAccount).toHaveBeenCalledTimes(1);

    const signedInProfile: UserProfile = {
      name: 'Ada Lovelace',
      email: 'ada@uni.edu',
      initials: 'AL',
      plan: 'Academic',
      provider: 'email',
      signedInAt: Date.now(),
    };
    const onSyncNow = vi.fn();
    const onSignOut = vi.fn();

    act(() => {
      root!.render(
        <ToastProvider>
          <AccountStatusButton
            userProfile={signedInProfile}
            isCloudAuthenticated
            syncStatus={{ status: 'synced', pendingCount: 0, lastSyncedAt: Date.now(), lastError: null }}
            onSyncNow={onSyncNow}
            onSignOut={onSignOut}
          />
        </ToastProvider>,
      );
    });

    const pill = el.querySelector('[data-testid="account-status-button"]') as HTMLButtonElement;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain('AL');
    expect(pill.textContent).toContain('Synced');

    act(() => {
      pill.click();
    });
    expect(document.body.textContent).toContain('Ada Lovelace');
    expect(document.body.textContent).toContain('ada@uni.edu');

    // Error state displays clear Sync issue - Retry indicator and Retry sync action
    act(() => {
      root!.render(
        <ToastProvider>
          <AccountStatusButton
            userProfile={signedInProfile}
            isCloudAuthenticated
            syncStatus={{
              status: 'error',
              pendingCount: 2,
              lastSyncedAt: null,
              lastError: 'Temporary sync issue',
            }}
            onSyncNow={onSyncNow}
            onSignOut={onSignOut}
          />
        </ToastProvider>,
      );
    });
    expect(pill.textContent).toContain('Sync issue - Retry');
    const retryButton = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Retry sync'),
    );
    expect(retryButton).toBeDefined();
    act(() => {
      retryButton!.click();
    });
    expect(onSyncNow).toHaveBeenCalledTimes(1);
  });

  it('surfaces serverModeReason=no_provider_keys truthfully in SettingsDialog Hosted mode', async () => {
    const profile: UserProfile = {
      name: 'Ada Lovelace',
      email: 'ada@uni.edu',
      initials: 'AL',
      plan: 'Academic',
      provider: 'email',
      signedInAt: Date.now(),
    };
    const cloud = makeMockCloudSession({
      profile,
      isAuthenticated: true,
      syncStatus: { status: 'synced', pendingCount: 0, lastSyncedAt: Date.now(), lastError: null },
    });
    const settings: AppSettings = {
      baseUrl: '',
      apiKey: '',
      liveModel: DEFAULT_AI_MODEL,
      consolidatorModel: DEFAULT_AI_MODEL,
      cfAccessClientId: '',
      cfAccessClientSecret: '',
      theme: 'light',
      hasApiKey: false,
      hasCfAccess: false,
      vaultStatus: 'ok',
    };
    const capabilities: HostCapabilities = {
      cloudSync: true,
      byokMode: true,
      assistantAvailable: true,
    };
    const unavailableCatalog: CloudModelCatalog = {
      catalogVersion: 1,
      updatedAt: 1000,
      defaultFastModel: 'gemini-2.5-flash-lite',
      defaultDeepModel: 'gemini-2.5-flash',
      models: [],
      serverModeAvailable: false,
      serverModeReason: 'no_provider_keys',
      byokAllowed: true,
    };

    mount(
      <CloudSessionContext.Provider value={cloud}>
        <SettingsDialog
          open
          settings={settings}
          capabilities={capabilities}
          hasCloudAuth
          theme="light"
          permissions={{
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          }}
          testConnectionResult={null}
          userProfile={profile}
          fetchHostedCatalog={async () => unavailableCatalog}
          onClose={vi.fn()}
          onSave={vi.fn()}
          onTestConnection={vi.fn()}
          onSetTheme={vi.fn()}
          onRequestPermission={vi.fn()}
        />
      </CloudSessionContext.Provider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const alert = document.body.querySelector('[data-testid="note-server-unavailable-alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('no AI service keys are configured on this server yet');
    expect(document.body.textContent).toContain('Cloud sync active');
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeStubCloudRuntime(initialBaseUrl: string | null) {
  let currentUrl = initialBaseUrl;
  const authNotifications: Array<{ authenticated: boolean; userId: string | null }> = [];
  const runtime = {
    getCloudBaseUrl: () => currentUrl,
    setCloudBaseUrl: (next: string | null) => {
      currentUrl = next;
    },
    getCloudSyncStatus: () => ({
      status: 'local' as const,
      pendingCount: 0,
      lastSyncedAt: null,
      lastError: null,
    }),
    notifyCloudAuthChanged: vi.fn(async (authenticated: boolean, userId: string | null) => {
      authNotifications.push({ authenticated, userId });
    }),
  } as unknown as HostRuntime;
  return { runtime, authNotifications };
}

function CloudSessionHarness({
  runtime,
  onSnapshot,
  children,
}: {
  runtime: HostRuntime;
  onSnapshot: (session: CloudSessionController) => void;
  children: ReactNode;
}) {
  const session = useCloudSession(runtime);
  onSnapshot(session);
  return (
    <I18nProvider>
      <CloudSessionContext.Provider value={session}>
        <CloudAuthGate
          isCompact={false}
          theme="light"
          onCompleteAuth={vi.fn()}
          onToggleTheme={vi.fn()}
        >
          {children}
        </CloudAuthGate>
      </CloudSessionContext.Provider>
    </I18nProvider>
  );
}

describe('useCloudSession persistent localStorage boot restore & StrictMode safety', () => {
  it('restores persisted localStorage session on boot with empty sessionStorage under StrictMode without flashing login, and stays subscribed to cross-tab sign-out', async () => {
    const now = Date.now();
    window.sessionStorage.clear();
    window.localStorage.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'https://api.keyleaf.dev',
        refreshToken: 'refresh_boot_1',
        expiresAt: now + 600_000,
        provider: 'email',
        user: {
          id: 'u_chuong',
          email: 'ntd.chuong@gmail.com',
          displayName: 'Chuong Nguyen',
          role: 'user',
          status: 'active',
        },
      }),
    );

    let resolveRefresh!: (res: Response) => void;
    let refreshCount = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/auth/providers')) {
        return Promise.resolve(
          jsonResponse({
            emailPassword: true,
            registrationEnabled: true,
            providers: {
              google: { enabled: false, displayName: 'Google' },
              facebook: { enabled: false, displayName: 'Facebook' },
              github: { enabled: false, displayName: 'GitHub' },
            },
          }),
        );
      }
      if (url.endsWith('/v1/auth/refresh')) {
        refreshCount += 1;
        const body = JSON.parse(String(init?.body)) as { refreshToken: string };
        expect(body.refreshToken).toBe('refresh_boot_1');
        return new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ error: 'NOT_FOUND' }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { runtime } = makeStubCloudRuntime('https://api.keyleaf.dev');
    const snapshotBox: { current: CloudSessionController | null } = { current: null };
    let everSawAuthGateBeforeRestore = false;

    const el = mount(
      <StrictMode>
        <CloudSessionHarness
          runtime={runtime}
          onSnapshot={(s) => {
            snapshotBox.current = s;
            if (!s.authBootstrapping && s.requiresAuthGate) {
              everSawAuthGateBeforeRestore = true;
            }
          }}
        >
          <div data-testid="protected-workspace">Workspace Ready</div>
        </CloudSessionHarness>
      </StrictMode>,
    );

    // While refresh is in flight, bootstrapping view is displayed and neither login nor workspace flashes
    expect(snapshotBox.current?.authBootstrapping).toBe(true);
    expect(el.querySelector('[data-view="auth-bootstrapping"]')).not.toBeNull();
    expect(el.querySelector('[data-view="auth-gate"]')).toBeNull();
    expect(el.querySelector('[data-testid="protected-workspace"]')).toBeNull();

    // Complete refresh -> enters app directly without ever flashing Login
    await act(async () => {
      resolveRefresh(
        jsonResponse({
          accessToken: 'access_boot_ram_only',
          refreshToken: 'refresh_boot_2',
          expiresAt: now + 900_000,
          tokenType: 'Bearer',
          user: {
            id: 'u_chuong',
            email: 'ntd.chuong@gmail.com',
            displayName: 'Chuong Nguyen',
            role: 'user',
            status: 'active',
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(refreshCount).toBe(1);
    expect(everSawAuthGateBeforeRestore).toBe(false);
    expect(snapshotBox.current?.authBootstrapping).toBe(false);
    expect(snapshotBox.current?.isAuthenticated).toBe(true);
    expect(snapshotBox.current?.requiresAuthGate).toBe(false);
    expect(el.querySelector('[data-testid="protected-workspace"]')).not.toBeNull();
    expect(el.querySelector('[data-view="auth-gate"]')).toBeNull();

    const stored = window.localStorage.getItem(CLOUD_SESSION_STORAGE_KEY);
    expect(stored).toContain('refresh_boot_2');
    expect(stored).not.toContain('access_boot_ram_only');
    expect(window.sessionStorage.getItem(CLOUD_SESSION_STORAGE_KEY)).toBeNull();

    // StrictMode remount MUST keep the window storage listener active so cross-tab sign-out locks immediately
    act(() => {
      window.localStorage.removeItem(CLOUD_SESSION_STORAGE_KEY);
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: CLOUD_SESSION_STORAGE_KEY,
          newValue: null,
          storageArea: window.localStorage,
        }),
      );
    });
    expect(snapshotBox.current?.isAuthenticated).toBe(false);
    expect(snapshotBox.current?.requiresAuthGate).toBe(true);
    expect(el.querySelector('[data-view="auth-gate"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="protected-workspace"]')).toBeNull();
  });

  it('probes same-origin cloud server and restores localStorage session directly into workspace under StrictMode', async () => {
    const now = Date.now();
    const probeResolvers: Array<(detected: string | null) => void> = [];
    sameOriginTestHooks.candidate = 'https://keyleaf.app';
    sameOriginTestHooks.probe = () =>
      new Promise<string | null>((resolve) => {
        probeResolvers.push(resolve);
      });

    window.sessionStorage.clear();
    window.localStorage.setItem(
      CLOUD_SESSION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: 'https://keyleaf.app',
        refreshToken: 'refresh_same_origin_1',
        expiresAt: now + 600_000,
        provider: 'google',
        user: {
          id: 'u_chuong',
          email: 'ntd.chuong@gmail.com',
          displayName: 'Chuong Nguyen',
          role: 'user',
          status: 'active',
        },
      }),
    );

    let resolveRefresh: ((res: Response) => void) | null = null;
    let refreshCount = 0;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://keyleaf.app/v1/auth/providers') {
        return Promise.resolve(
          jsonResponse({
            emailPassword: true,
            registrationEnabled: true,
            providers: {
              google: { enabled: true, displayName: 'Google' },
              facebook: { enabled: false, displayName: 'Facebook' },
              github: { enabled: false, displayName: 'GitHub' },
            },
          }),
        );
      }
      if (url === 'https://keyleaf.app/v1/auth/refresh') {
        refreshCount += 1;
        const body = JSON.parse(String(init?.body)) as { refreshToken: string };
        expect(body.refreshToken).toBe('refresh_same_origin_1');
        return new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ error: 'NOT_FOUND' }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { runtime } = makeStubCloudRuntime(null);
    const snapshotBox: { current: CloudSessionController | null } = { current: null };
    let everSawLoginGate = false;

    const el = mount(
      <StrictMode>
        <CloudSessionHarness
          runtime={runtime}
          onSnapshot={(s) => {
            snapshotBox.current = s;
            if (!s.authBootstrapping && s.requiresAuthGate) {
              everSawLoginGate = true;
            }
          }}
        >
          <div data-testid="protected-workspace">Same-Origin Workspace</div>
        </CloudSessionHarness>
      </StrictMode>,
    );

    // 1. During same-origin probe: stays in authBootstrapping (no login/workspace flash)
    expect(snapshotBox.current?.authBootstrapping).toBe(true);
    expect(el.querySelector('[data-view="auth-bootstrapping"]')).not.toBeNull();
    expect(el.querySelector('[data-view="auth-gate"]')).toBeNull();
    expect(el.querySelector('[data-testid="protected-workspace"]')).toBeNull();
    expect(probeResolvers.length).toBeGreaterThanOrEqual(1);

    // 2. Resolve same-origin probe -> cloudBaseUrl becomes https://keyleaf.app, refresh starts, STILL authBootstrapping!
    await act(async () => {
      for (const resolveProbe of probeResolvers) {
        resolveProbe('https://keyleaf.app');
      }
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(snapshotBox.current?.cloudBaseUrl).toBe('https://keyleaf.app');
    expect(snapshotBox.current?.authBootstrapping).toBe(true);
    expect(el.querySelector('[data-view="auth-bootstrapping"]')).not.toBeNull();
    expect(el.querySelector('[data-view="auth-gate"]')).toBeNull();
    expect(resolveRefresh).not.toBeNull();

    // 3. Resolve /v1/auth/refresh -> enters workspace directly without EVER flashing login!
    await act(async () => {
      resolveRefresh!(
        jsonResponse({
          accessToken: 'access_same_origin_ram',
          refreshToken: 'refresh_same_origin_2',
          expiresAt: now + 900_000,
          tokenType: 'Bearer',
          user: {
            id: 'u_chuong',
            email: 'ntd.chuong@gmail.com',
            displayName: 'Chuong Nguyen',
            role: 'user',
            status: 'active',
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(refreshCount).toBe(1);
    expect(everSawLoginGate).toBe(false);
    expect(snapshotBox.current?.cloudBaseUrl).toBe('https://keyleaf.app');
    expect(snapshotBox.current?.authBootstrapping).toBe(false);
    expect(snapshotBox.current?.isAuthenticated).toBe(true);
    expect(snapshotBox.current?.requiresAuthGate).toBe(false);
    expect(el.querySelector('[data-testid="protected-workspace"]')).not.toBeNull();
    expect(el.querySelector('[data-view="auth-gate"]')).toBeNull();
    expect(window.localStorage.getItem(CLOUD_SESSION_STORAGE_KEY)).toContain(
      'refresh_same_origin_2',
    );
    expect(window.localStorage.getItem(CLOUD_SESSION_STORAGE_KEY)).not.toContain(
      'access_same_origin_ram',
    );
  });
});
