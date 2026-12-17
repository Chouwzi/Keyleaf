// @vitest-environment happy-dom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, LANGUAGE_STORAGE_KEY } from '../i18n';
import {
  initPwaRuntime,
  PWA_INSTALL_DISMISSED_KEY,
  resetPwaRuntimeForTests,
  type BeforeInstallPromptEventLike,
  type LaunchParamsLike,
  type LaunchQueueLike,
  type PwaWindowLike,
  type ServiceWorkerLike,
  type WakeLockSentinelLike,
} from '../shared/pwaLifecycle';
import { ToastProvider, ToastViewport } from '../ui-primitives';
import {
  IosInstallGuideDialog,
  PwaInstallBanner,
  PwaSettingsInstallSection,
  usePwaWorkspaceEffects,
  type UsePwaWorkspaceEffectsOptions,
} from './PwaInstallControl';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function mount(element: ReactElement): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider>
        <ToastProvider>
          {element}
          <ToastViewport isCompact={false} />
        </ToastProvider>
      </I18nProvider>,
    );
  });
  return container;
}

function createEventHub() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  return {
    addEventListener(type: string, listener: (event: Event) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string, event: Event = { type } as Event) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event);
      }
    },
  };
}

function makeMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => {
      backing.delete(k);
    },
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
}

function createMockPwaEnv(options: {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  standaloneMedia?: boolean;
  pathname?: string;
  search?: string;
  hash?: string;
  launchQueue?: LaunchQueueLike;
  serviceWorker?: NonNullable<PwaWindowLike['navigator']>['serviceWorker'];
  wakeLock?: NonNullable<PwaWindowLike['navigator']>['wakeLock'];
  extra?: Partial<PwaWindowLike>;
} = {}) {
  const winHub = createEventHub();
  const docHub = createEventHub();
  const storage = makeMemoryStorage();
  const replaceState = vi.fn();
  const reload = vi.fn();

  const win: PwaWindowLike = {
    isSecureContext: true,
    location: {
      protocol: 'https:',
      hostname: 'keyleaf.app',
      pathname: options.pathname ?? '/app/',
      search: options.search ?? '',
      hash: options.hash ?? '',
      reload,
    },
    history: {
      state: null,
      replaceState,
    },
    navigator: {
      userAgent:
        options.userAgent ??
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      platform: options.platform ?? 'Win32',
      maxTouchPoints: options.maxTouchPoints ?? 0,
      webdriver: false,
      standalone: options.standalone,
      serviceWorker: options.serviceWorker,
      wakeLock: options.wakeLock,
    },
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      addEventListener: docHub.addEventListener as NonNullable<PwaWindowLike['document']>['addEventListener'],
      removeEventListener: docHub.removeEventListener as NonNullable<PwaWindowLike['document']>['removeEventListener'],
    },
    localStorage: storage,
    launchQueue: options.launchQueue,
    matchMedia: (query: string) => ({
      matches: query === '(display-mode: standalone)' ? Boolean(options.standaloneMedia) : false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    ...options.extra,
  };

  return { win, storage, replaceState, reload, dispatchWindowEvent: winHub.dispatch };
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  document.body.replaceChildren();
  window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  resetPwaRuntimeForTests();
  vi.restoreAllMocks();
});

describe('PwaSettingsInstallSection', () => {
  it('hides completely inside native shells and default DOM test environments', () => {
    const elDefault = mount(<PwaSettingsInstallSection />);
    expect(elDefault.querySelector('[data-testid="pwa-settings-install-section"]')).toBeNull();

    act(() => root!.unmount());
    root = null;
    container?.remove();

    const nativeEnv = createMockPwaEnv({ extra: { AndroidBridge: {} } });
    initPwaRuntime(nativeEnv.win);
    const elNative = mount(<PwaSettingsInstallSection />);
    expect(elNative.querySelector('[data-testid="pwa-settings-install-section"]')).toBeNull();
  });

  it('shows Installed badge when running in standalone mode', () => {
    const env = createMockPwaEnv({ standaloneMedia: true });
    initPwaRuntime(env.win);
    const el = mount(<PwaSettingsInstallSection />);

    expect(el.querySelector('[data-testid="pwa-settings-install-section"]')).not.toBeNull();
    const badge = el.querySelector('[data-testid="pwa-installed-badge"]');
    expect(badge?.textContent).toContain('Installed');
    expect(el.querySelector('[data-testid="pwa-settings-install-btn"]')).toBeNull();
  });

  it('prompts native Chromium install and transitions to Installed badge when accepted', async () => {
    const env = createMockPwaEnv();
    initPwaRuntime(env.win);
    const prompt = vi.fn().mockResolvedValue(undefined);
    const bipEvent = {
      type: 'beforeinstallprompt',
      preventDefault: vi.fn(),
      prompt,
      userChoice: Promise.resolve({ outcome: 'accepted' as const }),
    } as unknown as BeforeInstallPromptEventLike;
    env.dispatchWindowEvent('beforeinstallprompt', bipEvent);

    const el = mount(<PwaSettingsInstallSection />);
    const btn = el.querySelector<HTMLButtonElement>('[data-testid="pwa-settings-install-btn"]');
    expect(btn?.textContent).toContain('Install Keyleaf');

    await act(async () => {
      btn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-testid="pwa-installed-badge"]')?.textContent).toContain('Installed');
  });

  it('opens iOS 2-step guide on iPadOS Safari and renders Vietnamese copy accurately', () => {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'vi');
    const env = createMockPwaEnv({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    });
    initPwaRuntime(env.win);

    const el = mount(<PwaSettingsInstallSection />);
    const btn = el.querySelector<HTMLButtonElement>('[data-testid="pwa-settings-install-btn"]');
    expect(btn?.textContent).toContain('Cài đặt Keyleaf');

    act(() => {
      btn!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Chạm nút Chia sẻ');
    expect(dialog?.textContent).toContain('Chọn Thêm vào MH chính');
    expect(dialog?.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2);

    const doneBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="pwa-ios-guide-done"]');
    act(() => {
      doneBtn!.click();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('shows subtle guidance without a broken install button on unsupported browsers and Chromium address-bar hint when prompt has not fired', () => {
    const firefoxEnv = createMockPwaEnv({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
    });
    initPwaRuntime(firefoxEnv.win);

    const el = mount(<PwaSettingsInstallSection />);
    const section = el.querySelector('[data-testid="pwa-settings-install-section"]');
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain('Chrome, Edge, or Safari');
    expect(el.querySelector('[data-testid="pwa-settings-install-btn"]')).toBeNull();

    act(() => root!.unmount());
    root = null;
    container?.remove();
    resetPwaRuntimeForTests();

    // Chrome/Edge without beforeinstallprompt shows address-bar/menu hint instead of unsupported copy
    const chromeEnv = createMockPwaEnv();
    initPwaRuntime(chromeEnv.win);
    const chromeEl = mount(<PwaSettingsInstallSection />);
    const chromeSection = chromeEl.querySelector('[data-testid="pwa-settings-install-section"]');
    expect(chromeSection?.textContent).toContain('browser address bar or menu');
    expect(chromeSection?.textContent).not.toContain('Open Keyleaf in Chrome, Edge, or Safari');
    expect(chromeEl.querySelector('[data-testid="pwa-settings-install-btn"]')).toBeNull();

    // Vietnamese copy for Chromium hint
    act(() => root!.unmount());
    root = null;
    container?.remove();
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'vi');
    const chromeViEl = mount(<PwaSettingsInstallSection />);
    expect(
      chromeViEl.querySelector('[data-testid="pwa-settings-install-section"]')?.textContent,
    ).toContain('thanh địa chỉ hoặc menu trình duyệt');
  });
});

describe('PwaInstallBanner & IosInstallGuideDialog', () => {
  it('renders on Chromium when beforeinstallprompt is ready and hides cleanly on dismiss', () => {
    const env = createMockPwaEnv();
    initPwaRuntime(env.win);
    const el = mount(<PwaInstallBanner />);

    // Hidden before beforeinstallprompt
    expect(el.querySelector('[data-testid="pwa-install-banner"]')).toBeNull();

    act(() => {
      env.dispatchWindowEvent('beforeinstallprompt', {
        type: 'beforeinstallprompt',
        preventDefault: vi.fn(),
        prompt: vi.fn().mockResolvedValue(undefined),
        userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
      } as unknown as BeforeInstallPromptEventLike);
    });

    expect(el.querySelector('[data-testid="pwa-install-banner"]')).not.toBeNull();

    const dismissBtn = el.querySelector<HTMLButtonElement>('[data-testid="pwa-banner-dismiss-btn"]');
    act(() => {
      dismissBtn!.click();
    });

    expect(el.querySelector('[data-testid="pwa-install-banner"]')).toBeNull();
    expect(env.storage.getItem(PWA_INSTALL_DISMISSED_KEY)).toBe('1');
  });

  it('renders English 2-step instructions in IosInstallGuideDialog', () => {
    mount(<IosInstallGuideDialog open={true} onClose={vi.fn()} />);
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Tap the Share button');
    expect(dialog?.textContent).toContain('Tap Add to Home Screen');
  });
});

describe('usePwaWorkspaceEffects', () => {
  function Harness(props: UsePwaWorkspaceEffectsOptions) {
    usePwaWorkspaceEffects(props);
    return null;
  }

  it('suppresses SW update toast during active recording and surfaces it once idle, keeping screen awake during recording', async () => {
    const swHub = createEventHub();
    const postMessage = vi.fn();
    const waitingWorker: ServiceWorkerLike = { state: 'installed', postMessage };
    const releaseSentinel = vi.fn().mockResolvedValue(undefined);
    const wakeRequest = vi.fn(
      async (): Promise<WakeLockSentinelLike> => ({
        released: false,
        release: releaseSentinel,
      }),
    );

    const env = createMockPwaEnv({
      serviceWorker: {
        controller: { scriptURL: 'https://keyleaf.app/app/sw.js' },
        register: vi.fn().mockResolvedValue({
          waiting: waitingWorker,
          installing: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
        addEventListener: swHub.addEventListener as NonNullable<
          NonNullable<PwaWindowLike['navigator']>['serviceWorker']
        >['addEventListener'],
        removeEventListener: swHub.removeEventListener as NonNullable<
          NonNullable<PwaWindowLike['navigator']>['serviceWorker']
        >['removeEventListener'],
      },
      wakeLock: { request: wakeRequest },
    });

    initPwaRuntime(env.win);
    await Promise.resolve();
    await Promise.resolve();

    const baseProps: UsePwaWorkspaceEffectsOptions = {
      isRecording: true,
      isCaptureBusy: true,
      isNativeHost: false,
      hydrated: true,
      authBlocked: false,
      defaultCourseId: 'course_1',
      onOpenLibrary: vi.fn(),
      onOpenNewLecture: vi.fn(),
      onCreateCourse: vi.fn(),
      targetWindow: env.win,
    };

    const el = mount(<Harness {...baseProps} />);
    await act(async () => {
      await Promise.resolve();
    });

    // Update toast MUST NOT show during recording, while screen keep-awake IS acquired
    expect(el.querySelector('[data-toast-id="pwa-update-available"]')).toBeNull();
    expect(wakeRequest).toHaveBeenCalledWith('screen');

    // Recording stops -> keep-awake releases AND update toast appears
    await act(async () => {
      root!.render(
        <I18nProvider>
          <ToastProvider>
            <Harness {...baseProps} isRecording={false} isCaptureBusy={false} />
            <ToastViewport isCompact={false} />
          </ToastProvider>
        </I18nProvider>,
      );
      await Promise.resolve();
    });

    expect(releaseSentinel).toHaveBeenCalledTimes(1);
    const toast = el.querySelector('[data-toast-id="pwa-update-available"]');
    expect(toast).not.toBeNull();
    expect(toast?.textContent).toContain('Update available');

    const reloadBtn = Array.from(toast!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Reload',
    );
    expect(reloadBtn).toBeDefined();
    act(() => {
      reloadBtn!.click();
    });
    expect(postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  });

  it('defers ?action=new-lecture cleanly while unauthenticated and dispatches once signed in', () => {
    const env = createMockPwaEnv({ search: '?action=new-lecture' });
    const onOpenLibrary = vi.fn();
    const onOpenNewLecture = vi.fn();
    const onCreateCourse = vi.fn();

    const baseProps: UsePwaWorkspaceEffectsOptions = {
      isRecording: false,
      isCaptureBusy: false,
      isNativeHost: false,
      hydrated: true,
      authBlocked: true,
      defaultCourseId: 'course_42',
      onOpenLibrary,
      onOpenNewLecture,
      onCreateCourse,
      targetWindow: env.win,
    };

    mount(<Harness {...baseProps} />);
    expect(env.replaceState).toHaveBeenCalledWith(null, '', '/app/');
    expect(onOpenNewLecture).not.toHaveBeenCalled();

    // Sign-in completes -> deferred new-lecture action fires safely
    act(() => {
      root!.render(
        <I18nProvider>
          <ToastProvider>
            <Harness {...baseProps} authBlocked={false} />
            <ToastViewport isCompact={false} />
          </ToastProvider>
        </I18nProvider>,
      );
    });

    expect(onOpenNewLecture).toHaveBeenCalledWith('course_42');
    expect(onOpenLibrary).not.toHaveBeenCalled();
    expect(onCreateCourse).not.toHaveBeenCalled();
  });

  it('handles ?action=library and falls back to onCreateCourse when ?action=new-lecture has no courses', () => {
    const libEnv = createMockPwaEnv({ search: '?action=library' });
    const onOpenLibrary = vi.fn();
    mount(
      <Harness
        isRecording={false}
        isCaptureBusy={false}
        isNativeHost={false}
        hydrated={true}
        authBlocked={false}
        defaultCourseId={null}
        onOpenLibrary={onOpenLibrary}
        onOpenNewLecture={vi.fn()}
        onCreateCourse={vi.fn()}
        targetWindow={libEnv.win}
      />,
    );
    expect(onOpenLibrary).toHaveBeenCalledTimes(1);

    act(() => root!.unmount());
    root = null;
    container?.remove();

    const emptyEnv = createMockPwaEnv({ search: '?action=new-lecture' });
    const onCreateCourse = vi.fn();
    mount(
      <Harness
        isRecording={false}
        isCaptureBusy={false}
        isNativeHost={false}
        hydrated={true}
        authBlocked={false}
        defaultCourseId={null}
        onOpenLibrary={vi.fn()}
        onOpenNewLecture={vi.fn()}
        onCreateCourse={onCreateCourse}
        targetWindow={emptyEnv.win}
      />,
    );
    expect(onCreateCourse).toHaveBeenCalledTimes(1);
  });

  it('handles warm focus-existing launchQueue shortcuts, deduplicates cold launch, respects capture/auth guards, and reloads after external multi-tab SW activation', async () => {
    let launchConsumer: ((params: LaunchParamsLike) => void) | null = null;
    const swHub = createEventHub();
    let workerState = 'installed';
    const worker: ServiceWorkerLike = {
      get state() {
        return workerState;
      },
      postMessage: vi.fn(),
    };
    let currentWaiting: ServiceWorkerLike | null = worker;

    const env = createMockPwaEnv({
      pathname: '/app/',
      search: '?action=new-lecture',
      launchQueue: {
        setConsumer: (fn) => {
          launchConsumer = fn;
          // Simulate Chromium immediately flushing the cold launch URL into launchQueue
          fn({ targetURL: 'https://keyleaf.app/app/?action=new-lecture' });
        },
      },
      serviceWorker: {
        controller: { scriptURL: 'https://keyleaf.app/app/sw.js' },
        register: vi.fn().mockResolvedValue({
          get waiting() {
            return currentWaiting;
          },
          installing: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
        addEventListener: swHub.addEventListener as NonNullable<
          NonNullable<PwaWindowLike['navigator']>['serviceWorker']
        >['addEventListener'],
        removeEventListener: swHub.removeEventListener as NonNullable<
          NonNullable<PwaWindowLike['navigator']>['serviceWorker']
        >['removeEventListener'],
      },
    });

    initPwaRuntime(env.win);
    await Promise.resolve();
    await Promise.resolve();

    const onOpenLibrary = vi.fn();
    const onOpenNewLecture = vi.fn();
    const onCreateCourse = vi.fn();
    const baseProps: UsePwaWorkspaceEffectsOptions = {
      isRecording: false,
      isCaptureBusy: false,
      isNativeHost: false,
      hydrated: true,
      authBlocked: false,
      defaultCourseId: 'course_9',
      onOpenLibrary,
      onOpenNewLecture,
      onCreateCourse,
      targetWindow: env.win,
    };

    const el = mount(<Harness {...baseProps} />);
    // Cold launch fires strictly once even though launchQueue flushed the same cold URL
    expect(onOpenNewLecture).toHaveBeenCalledTimes(1);
    expect(onOpenNewLecture).toHaveBeenCalledWith('course_9');
    expect(launchConsumer).not.toBeNull();

    // Warm shortcut -> Library
    act(() => {
      launchConsumer!({ targetURL: 'https://keyleaf.app/app/?action=library' });
    });
    expect(onOpenLibrary).toHaveBeenCalledTimes(1);

    // Start recording -> warm new-lecture shortcut must NOT interrupt capture; external SW activation must NOT reload
    act(() => {
      root!.render(
        <I18nProvider>
          <ToastProvider>
            <Harness {...baseProps} isRecording={true} isCaptureBusy={true} />
            <ToastViewport isCompact={false} />
          </ToastProvider>
        </I18nProvider>,
      );
    });
    act(() => {
      launchConsumer!({ targetURL: 'https://keyleaf.app/app/?action=new-lecture' });
      currentWaiting = null;
      workerState = 'activated';
      swHub.dispatch('controllerchange');
    });
    expect(onOpenNewLecture).toHaveBeenCalledTimes(1);
    expect(env.reload).not.toHaveBeenCalled();

    // Stop recording -> Update toast reappears and Reload directly reloads once
    act(() => {
      root!.render(
        <I18nProvider>
          <ToastProvider>
            <Harness {...baseProps} isRecording={false} isCaptureBusy={false} />
            <ToastViewport isCompact={false} />
          </ToastProvider>
        </I18nProvider>,
      );
    });
    const toast = el.querySelector('[data-toast-id="pwa-update-available"]');
    expect(toast).not.toBeNull();
    const reloadBtn = Array.from(toast!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Reload',
    );
    act(() => {
      reloadBtn!.click();
    });
    expect(env.reload).toHaveBeenCalledTimes(1);
  });
});
