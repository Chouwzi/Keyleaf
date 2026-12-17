// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_AUTH_USER_MESSAGES,
  DEFAULT_AI_MODEL,
  type AppSettings,
  type CloudAuthProvidersResponse,
  type CloudModelCatalog,
  type HostCapabilities,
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
import { CloudSessionContext, type CloudSessionController } from './useCloudSession';
import { GUEST_USER_PROFILE, type UserProfile } from './useWorkspaceStorage';
import { WelcomeSignInView } from './WelcomeSignInView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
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
});

function mount(node: React.ReactNode) {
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

  it('auto-detects browser language on WelcomeSignInView and lets visitors switch language via the header menu', () => {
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

      const trigger = el.querySelector<HTMLButtonElement>('[data-testid="auth-language-trigger"]');
      expect(trigger).not.toBeNull();
      act(() => {
        trigger!.click();
      });

      const enOption = el.querySelector<HTMLButtonElement>('[data-testid="auth-language-option-en"]');
      expect(enOption).not.toBeNull();
      act(() => {
        enOption!.click();
      });

      expect(el.textContent).toContain('Welcome back');
      expect(el.textContent).toContain('Sign in to Keyleaf');
      expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('en');
      expect(window.localStorage.getItem(LANDING_LANGUAGE_STORAGE_KEY)).toBe('en');
    } finally {
      window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
      window.localStorage.removeItem(LANDING_LANGUAGE_STORAGE_KEY);
      if (origLanguages) Object.defineProperty(window.navigator, 'languages', origLanguages);
      if (origLanguage) Object.defineProperty(window.navigator, 'language', origLanguage);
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
