// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_SYNC_USER_MESSAGES,
  DEFAULT_AI_MODEL,
  loadStoredServiceMode,
  saveStoredServiceMode,
  type AppSettings,
  type CloudModelCatalog,
  type HostCapabilities,
} from '../bridge-client';
import {
  createSampleFastModel,
  createSampleHostedCatalog,
  makeMemoryStorage,
} from '../bridge-client/testCatalogFixtures';
import { ToastProvider } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';
import { SettingsDialog } from './SettingsDialog';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_CATALOG: CloudModelCatalog = createSampleHostedCatalog({
  defaultDeepModel: 'gemini-2.5-flash',
  models: [
    createSampleFastModel({ isDefaultFast: true, isDefaultDeep: false }),
    createSampleFastModel({
      id: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      tier: 'balanced',
      priority: 20,
      isDefaultFast: false,
      isDefaultDeep: true,
    }),
  ],
});

const BASE_SETTINGS: AppSettings = {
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
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function mountSettings(props: {
  settings?: AppSettings;
  capabilities?: HostCapabilities;
  cloudBaseUrl?: string | null;
  storage?: Storage;
  fetchHostedCatalog?: () => Promise<CloudModelCatalog>;
  probePersonalModels?: (
    settings: AppSettings,
  ) => Promise<{ ok: boolean; models: Array<{ id: string; displayName: string }>; error?: string }>;
  onSave?: (settings: AppSettings) => void;
  onClose?: () => void;
  onTestConnection?: (settings: AppSettings) => void;
  onOpenAccount?: () => void;
}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onSave = props.onSave ?? vi.fn();
  const onClose = props.onClose ?? vi.fn();
  const onTestConnection = props.onTestConnection ?? vi.fn();

  act(() => {
    root!.render(
      <ToastProvider>
        <SettingsDialog
          open
          settings={props.settings ?? BASE_SETTINGS}
          capabilities={props.capabilities}
          cloudBaseUrl={props.cloudBaseUrl}
          serviceModeStorage={props.storage}
          fetchHostedCatalog={props.fetchHostedCatalog}
          probePersonalModels={props.probePersonalModels}
          theme="light"
          permissions={{
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          }}
          testConnectionResult={null}
          onClose={onClose}
          onSave={onSave}
          onTestConnection={onTestConnection}
          onSetTheme={vi.fn()}
          onRequestPermission={vi.fn()}
          onOpenAccount={props.onOpenAccount}
        />
      </ToastProvider>,
    );
  });

  return {
    dialog: document.body.querySelector('[role="dialog"]') as HTMLElement,
    onSave,
    onClose,
    onTestConnection,
  };
}

describe('NoteServerSettingsSection (Keyleaf Server vs Personal Service Free BYOK)', () => {
  it('defaults to Personal Service with all legacy DOM IDs and zero network fetches when cloudSync is false', () => {
    const fetchHostedCatalog = vi.fn(async () => SAMPLE_CATALOG);
    const { dialog } = mountSettings({
      capabilities: { cloudSync: false, byokMode: true, assistantAvailable: true },
      fetchHostedCatalog,
    });

    expect(dialog.querySelector('#settings-server-address')).not.toBeNull();
    expect(dialog.querySelector('#settings-access-key')).not.toBeNull();
    expect(dialog.querySelector('#settings-fast-mode')).not.toBeNull();
    expect(dialog.querySelector('#settings-deep-mode')).not.toBeNull();
    expect(dialog.textContent).toContain('Private Access');
    expect(dialog.textContent).toContain('Test Connection');
    expect(dialog.querySelector('[aria-label="Note service mode"]')).toBeNull();
    expect(fetchHostedCatalog).not.toHaveBeenCalled();
  });

  it('loads hosted server models, self-heals unavailable mode, hides personal Access Key, and switches non-destructively to Personal Service', async () => {
    const storage = makeMemoryStorage();
    const fetchHostedCatalog = vi.fn(async () => SAMPLE_CATALOG);
    const onSave = vi.fn();
    const onOpenAccount = vi.fn();

    const { dialog } = mountSettings({
      settings: {
        ...BASE_SETTINGS,
        liveModel: 'retired-model-v0',
        consolidatorModel: 'retired-deep-v0',
      },
      capabilities: { cloudSync: true, byokMode: true, assistantAvailable: true },
      storage,
      fetchHostedCatalog,
      onSave,
      onOpenAccount,
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchHostedCatalog).toHaveBeenCalledTimes(1);
    expect(dialog.textContent).toContain('Gemini Flash Lite (Default)');

    // Hosted panel hides personal server address & access key, shows guest sign-in prompt and self-heal notice
    expect(dialog.querySelector('[data-testid="note-server-hosted-panel"]')).not.toBeNull();
    expect(dialog.querySelector('#settings-server-address')).toBeNull();
    expect(dialog.querySelector('#settings-access-key')).toBeNull();
    expect(dialog.textContent).toContain('Sign in to start live notes with Keyleaf Server.');
    expect(dialog.textContent).toContain(
      'Your previous mode was unavailable and was switched to the server default.',
    );

    // Selecting Fast Note Mode via CustomSelect uses zero native <select> elements
    expect(dialog.querySelectorAll('select')).toHaveLength(0);
    const fastTrigger = dialog.querySelector('#settings-fast-mode') as HTMLButtonElement;
    expect(fastTrigger.getAttribute('role')).toBe('combobox');
    act(() => {
      fastTrigger.click();
    });
    const optionBtn = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Gemini 2.5 Flash'),
    ) as HTMLButtonElement;
    expect(optionBtn).toBeDefined();
    act(() => {
      optionBtn.click();
    });

    // Switch to Personal Service (Free) — draft only until Save (F-01)
    const personalRadio = Array.from(
      dialog.querySelectorAll('[aria-label="Note service mode"] [role="radio"]'),
    ).find((b) => b.textContent?.includes('Personal Service')) as HTMLButtonElement;
    expect(personalRadio).toBeDefined();
    act(() => {
      personalRadio.click();
    });

    expect(loadStoredServiceMode(storage)).toBeNull();
    expect(dialog.querySelector('#settings-server-address')).not.toBeNull();
    expect(dialog.querySelector('#settings-access-key')).not.toBeNull();

    // Save commits stored service mode and passes the chosen model without losing values
    const saveBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement;
    act(() => {
      saveBtn.click();
    });
    expect(loadStoredServiceMode(storage)).toBe('personal');
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        liveModel: 'gemini-2.5-flash',
        consolidatorModel: 'gemini-2.5-flash',
      }),
    );
  });

  it('probes Personal Service /models on user click and still allows typing a custom mode name', async () => {
    const probePersonalModels = vi.fn(async () => ({
      ok: true,
      models: [
        { id: DEFAULT_AI_MODEL, displayName: DEFAULT_AI_MODEL },
        { id: 'gpt-4o-mini', displayName: 'gpt-4o-mini' },
      ],
    }));

    const { dialog } = mountSettings({
      settings: {
        ...BASE_SETTINGS,
        baseUrl: 'https://my-gateway.example/v1',
        apiKey: 'sk-personal',
      },
      capabilities: { cloudSync: false, byokMode: true, assistantAvailable: true },
      probePersonalModels,
    });

    const checkBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Check available modes'),
    ) as HTMLButtonElement;
    expect(checkBtn).toBeDefined();
    expect(checkBtn.disabled).toBe(false);

    await act(async () => {
      checkBtn.click();
      await Promise.resolve();
    });

    expect(probePersonalModels).toHaveBeenCalledTimes(1);
    expect(dialog.textContent).toContain('Loaded 2 modes from your server.');

    // CustomSelect is now shown for Fast Note Mode; choosing "Custom mode name" reveals direct CustomInput
    const fastSelect = dialog.querySelector('#settings-fast-mode') as HTMLButtonElement;
    expect(fastSelect.getAttribute('role')).toBe('combobox');
    act(() => {
      fastSelect.click();
    });
    const customOption = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Custom mode name'),
    ) as HTMLButtonElement;
    act(() => {
      customOption.click();
    });

    const customInput = dialog.querySelector('#settings-fast-mode') as HTMLInputElement;
    expect(customInput.tagName).toBe('INPUT');
  });

  it('keeps direct model text input usable when personal /models probe fails', async () => {
    const probePersonalModels = vi.fn(async () => ({
      ok: false,
      models: [],
      error: 'Could not load mode list. Enter a mode name directly.',
    }));

    const { dialog } = mountSettings({
      settings: {
        ...BASE_SETTINGS,
        baseUrl: 'https://blocked.example/v1',
      },
      capabilities: { cloudSync: false, byokMode: true, assistantAvailable: true },
      probePersonalModels,
    });

    const checkBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Check available modes'),
    ) as HTMLButtonElement;

    await act(async () => {
      checkBtn.click();
      await Promise.resolve();
    });

    expect(dialog.textContent).toContain('Could not load mode list. Enter a mode name directly.');
    const fastInput = dialog.querySelector('#settings-fast-mode') as HTMLInputElement;
    expect(fastInput.tagName).toBe('INPUT');
  });

  it('sends credentials: omit on unauthenticated GET /v1/models when loading hosted catalog directly', async () => {
    const storage = makeMemoryStorage();
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(SAMPLE_CATALOG), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchSpy);

    try {
      const { dialog } = mountSettings({
        capabilities: { cloudSync: true, byokMode: true, assistantAvailable: true },
        cloudBaseUrl: 'https://api.keyleaf.dev',
        storage,
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [reqUrl, reqInit] = vi.mocked(fetchSpy).mock.calls[0]!;
      expect(String(reqUrl)).toBe('https://api.keyleaf.dev/v1/models');
      expect(reqInit?.credentials).toBe('omit');
      expect((reqInit?.headers as Headers | undefined)?.get('Authorization')).toBeNull();
      expect(dialog.textContent).toContain('Gemini Flash Lite (Default)');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('never mutates stored service mode on toggle or Cancel, and preserves custom Personal BYOK models when previewing Hosted tab (F-01, F-07)', async () => {
    const storage = makeMemoryStorage();
    saveStoredServiceMode('personal', storage);
    const fetchHostedCatalog = vi.fn(async () => SAMPLE_CATALOG);
    const onSave = vi.fn();
    const onClose = vi.fn();

    const { dialog } = mountSettings({
      settings: {
        ...BASE_SETTINGS,
        baseUrl: 'http://127.0.0.1:8045/v1',
        hasApiKey: true,
        apiKey: '',
        liveModel: 'gpt-4o-mini-audio',
        consolidatorModel: 'claude-3-7-sonnet',
      },
      capabilities: { cloudSync: true, byokMode: true, assistantAvailable: true },
      storage,
      fetchHostedCatalog,
      onSave,
      onClose,
    });

    // Click Keyleaf Server tab to preview hosted catalog (self-heals hosted draft only)
    const hostedRadio = Array.from(
      dialog.querySelectorAll('[aria-label="Note service mode"] [role="radio"]'),
    ).find((b) => b.textContent?.includes('Keyleaf Server')) as HTMLButtonElement;
    act(() => {
      hostedRadio.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchHostedCatalog).toHaveBeenCalledTimes(1);
    expect(loadStoredServiceMode(storage)).toBe('personal');

    // Click Cancel -> localStorage MUST remain 'personal' and onSave MUST NOT run
    const cancelBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement;
    act(() => {
      cancelBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
    expect(loadStoredServiceMode(storage)).toBe('personal');

    // Switch back to Personal Service -> custom BYOK models MUST be restored intact (F-07)
    const personalRadio = Array.from(
      dialog.querySelectorAll('[aria-label="Note service mode"] [role="radio"]'),
    ).find((b) => b.textContent?.includes('Personal Service')) as HTMLButtonElement;
    act(() => {
      personalRadio.click();
    });
    const fastInput = dialog.querySelector('#settings-fast-mode') as HTMLInputElement;
    const deepInput = dialog.querySelector('#settings-deep-mode') as HTMLInputElement;
    expect(fastInput.value).toBe('gpt-4o-mini-audio');
    expect(deepInput.value).toBe('claude-3-7-sonnet');

    const saveBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement;
    act(() => {
      saveBtn.click();
    });
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        liveModel: 'gpt-4o-mini-audio',
        consolidatorModel: 'claude-3-7-sonnet',
      }),
    );
    expect(loadStoredServiceMode(storage)).toBe('personal');
  });

  it('forwards redacted saved-key state to probePersonalModels seam and allowlists all hosted plain error messages (F-06, F-09)', async () => {
    const probePersonalModels = vi.fn(async () => ({
      ok: true,
      models: [{ id: 'gpt-4o-mini', displayName: 'gpt-4o-mini' }],
    }));

    const { dialog } = mountSettings({
      settings: {
        ...BASE_SETTINGS,
        baseUrl: 'https://my-gateway.example/v1',
        hasApiKey: true,
        apiKey: '',
      },
      capabilities: { cloudSync: false, byokMode: true, assistantAvailable: true },
      probePersonalModels,
    });

    const checkBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Check available modes'),
    ) as HTMLButtonElement;
    await act(async () => {
      checkBtn.click();
      await Promise.resolve();
    });
    expect(probePersonalModels).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://my-gateway.example/v1',
        hasApiKey: true,
        apiKey: '',
      }),
      expect.any(AbortSignal),
    );

    // F-09: plainErrors allowlist preserves FORBIDDEN, INVALID_SERVER_ADDRESS, and INTERNAL_ERROR
    expect(sanitizePlainError(CLOUD_SYNC_USER_MESSAGES.FORBIDDEN)).toBe(
      CLOUD_SYNC_USER_MESSAGES.FORBIDDEN,
    );
    expect(sanitizePlainError(CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS)).toBe(
      CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
    );
    expect(sanitizePlainError(CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR)).toBe(
      CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
    );
  });

  it('#140/#144 (S7): renders sticky 4-section jump nav, Remember access keys toggle with honest status copy, and NoteLanguageSelector', () => {
    const setRememberKeys = vi.fn().mockResolvedValue(true);
    let remembered = true;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <ToastProvider>
          <SettingsDialog
            open
            settings={{
              ...BASE_SETTINGS,
              baseUrl: 'https://proxy.example.com/v1',
              hasApiKey: true,
              apiKey: '',
            }}
            theme="light"
            permissions={{
              microphoneGranted: true,
              notificationsGranted: true,
              batteryUnrestricted: true,
            }}
            testConnectionResult={null}
            secretPersistence={{
              supported: true,
              getRememberKeys: () => remembered,
              setRememberKeys: async (val) => {
                remembered = val;
                return setRememberKeys(val);
              },
              isHydrated: () => true,
            }}
            onClose={vi.fn()}
            onSave={vi.fn()}
            onTestConnection={vi.fn()}
            onSetTheme={vi.fn()}
            onRequestPermission={vi.fn()}
          />
        </ToastProvider>,
      );
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.querySelector('[data-testid="settings-section-nav"]')).not.toBeNull();
    expect(dialog.querySelector('[data-testid="settings-nav-audio"]')?.textContent).toBe('Audio');
    expect(dialog.querySelector('[data-testid="settings-nav-general"]')?.textContent).toBe('General');
    expect(dialog.querySelector('[data-testid="settings-nav-ai"]')?.textContent).toBe('AI & Keys');
    expect(dialog.querySelector('[data-testid="settings-nav-notes"]')?.textContent).toBe('Notes');
    expect(dialog.querySelector('#settings-section-audio')).not.toBeNull();
    expect(dialog.querySelector('#settings-section-general')).not.toBeNull();
    expect(dialog.querySelector('#settings-section-ai')).not.toBeNull();
    expect(dialog.querySelector('#settings-section-notes')).not.toBeNull();
    expect(dialog.querySelector('[data-testid="settings-note-language-selector"]')).not.toBeNull();

    const rememberSwitch = dialog.querySelector<HTMLButtonElement>('#settings-remember-keys-switch');
    expect(rememberSwitch).not.toBeNull();
    expect(rememberSwitch!.getAttribute('aria-checked')).toBe('true');
    expect(dialog.textContent).toContain('Saved securely on this device');

    act(() => {
      rememberSwitch!.click();
    });
    expect(rememberSwitch!.getAttribute('aria-checked')).toBe('false');
    expect(dialog.textContent).toContain('Saved for this tab only');

    // Clicking Save commits setRememberKeys(false)
    const saveBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement;
    act(() => {
      saveBtn.click();
    });
    expect(setRememberKeys).toHaveBeenCalledWith(false);
  });

  it('uses Liquid Glass SegmentedControl for Settings section nav and reports tab-only wording when secret vault is unsupported (#171/#172)', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <ToastProvider>
          <SettingsDialog
            open
            settings={{
              ...BASE_SETTINGS,
              baseUrl: 'https://proxy.example.com/v1',
              hasApiKey: true,
              apiKey: '',
            }}
            theme="light"
            permissions={{
              microphoneGranted: true,
              notificationsGranted: true,
              batteryUnrestricted: true,
            }}
            testConnectionResult={null}
            secretPersistence={{
              supported: false,
              getRememberKeys: () => true,
              setRememberKeys: async () => false,
              isHydrated: () => true,
            }}
            onClose={vi.fn()}
            onSave={vi.fn()}
            onTestConnection={vi.fn()}
            onSetTheme={vi.fn()}
            onRequestPermission={vi.fn()}
          />
        </ToastProvider>,
      );
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    const nav = dialog.querySelector('[data-testid="settings-section-nav"]') as HTMLElement;
    expect(nav.querySelector('[role="radiogroup"]')).not.toBeNull();
    expect(nav.querySelector('[data-testid="segmented-thumb"]')).not.toBeNull();

    // Clicking AI & Keys highlights AI & Keys immediately and does not snap back
    const aiBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="settings-nav-ai"]')!;
    act(() => {
      aiBtn.click();
    });
    expect(aiBtn.getAttribute('aria-checked')).toBe('true');

    // Unsupported vault MUST NOT claim "Saved securely on this device"
    expect(dialog.querySelector('#settings-remember-keys-switch')).toBeNull();
    expect(dialog.textContent).toContain('Saved for this tab only');
    expect(dialog.textContent).not.toContain('Saved securely on this device');
  });
});
