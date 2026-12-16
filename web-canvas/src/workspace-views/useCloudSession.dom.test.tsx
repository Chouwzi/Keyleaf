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
import { ToastProvider } from '../ui-primitives';
import { AccountStatusButton } from './AccountStatusButton';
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
  return {
    profile: GUEST_USER_PROFILE,
    saveProfile: vi.fn(),
    signOutToGuest: vi.fn(),
    isCloudConfigured: true,
    cloudBaseUrl: 'https://api.keyleaf.dev',
    isAuthenticated: false,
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
  it('hides unconfigured OAuth buttons in cloud mode and renders the quiet Apple HIG note beneath the form (User A3)', () => {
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
    const note = el.querySelector('[data-testid="welcome-oauth-unconfigured-note"]');
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain('Email and password sign-in is active.');
    expect(el.textContent).toContain('Continue without an account');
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
