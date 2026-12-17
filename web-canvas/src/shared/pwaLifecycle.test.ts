import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyPwaUpdate,
  consumePwaLaunchAction,
  createScreenKeepAwakeController,
  detectPwaPlatform,
  dismissPwaInstallPrompt,
  getPwaInstallState,
  initPwaRuntime,
  isPwaUpdateAvailable,
  isStandalonePwa,
  promptPwaInstall,
  PWA_INSTALL_DISMISSED_KEY,
  PWA_SERVICE_WORKER_PATH,
  PWA_UPDATE_CHECK_INTERVAL_MS,
  resetPwaRuntimeForTests,
  shouldEnablePwaRuntime,
  subscribePwaInstallState,
  subscribePwaLaunchActions,
  subscribePwaUpdate,
  type BeforeInstallPromptEventLike,
  type LaunchParamsLike,
  type LaunchQueueLike,
  type PwaInstallState,
  type PwaWindowLike,
  type ServiceWorkerContainerLike,
  type ServiceWorkerLike,
  type ServiceWorkerRegistrationLike,
  type WakeLockSentinelLike,
} from './pwaLifecycle';

type EventListenerMap = Map<string, Set<(event: Event) => void>>;

function createEventHub() {
  const listeners: EventListenerMap = new Map();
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

function createFakeBrowserWindow(overrides: {
  protocol?: string;
  hostname?: string;
  pathname?: string;
  search?: string;
  hash?: string;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  standaloneMedia?: boolean;
  readyState?: string;
  visibilityState?: string;
  isSecureContext?: boolean;
  webdriver?: boolean;
  localStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  launchQueue?: LaunchQueueLike;
  serviceWorker?: ServiceWorkerContainerLike;
  wakeLock?: NonNullable<PwaWindowLike['navigator']>['wakeLock'];
  extra?: Partial<PwaWindowLike>;
} = {}) {
  const winHub = createEventHub();
  const docHub = createEventHub();
  const reload = vi.fn();
  const replaceState = vi.fn();
  let visibilityState = overrides.visibilityState ?? 'visible';
  let readyState = overrides.readyState ?? 'complete';
  const storage = overrides.localStorage ?? makeMemoryStorage();

  const win: PwaWindowLike = {
    isSecureContext: overrides.isSecureContext ?? true,
    location: {
      protocol: overrides.protocol ?? 'https:',
      hostname: overrides.hostname ?? 'keyleaf.app',
      pathname: overrides.pathname ?? '/app/',
      search: overrides.search ?? '',
      hash: overrides.hash ?? '',
      origin: `${overrides.protocol ?? 'https:'}//${overrides.hostname ?? 'keyleaf.app'}`,
      reload,
    },
    history: {
      state: { from: 'test' },
      replaceState,
    },
    navigator: {
      userAgent:
        overrides.userAgent ??
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      platform: overrides.platform ?? 'Win32',
      maxTouchPoints: overrides.maxTouchPoints ?? 0,
      webdriver: overrides.webdriver ?? false,
      standalone: overrides.standalone,
      serviceWorker: overrides.serviceWorker,
      wakeLock: overrides.wakeLock,
    },
    document: {
      get readyState() {
        return readyState;
      },
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: docHub.addEventListener as NonNullable<PwaWindowLike['document']>['addEventListener'],
      removeEventListener: docHub.removeEventListener as NonNullable<PwaWindowLike['document']>['removeEventListener'],
    },
    localStorage: storage,
    launchQueue: overrides.launchQueue,
    matchMedia: (query: string) => ({
      matches: query === '(display-mode: standalone)' ? Boolean(overrides.standaloneMedia) : false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    ...overrides.extra,
  };

  return {
    win,
    storage,
    reload,
    replaceState,
    dispatchWindowEvent: winHub.dispatch,
    setVisibilityState(next: 'visible' | 'hidden') {
      visibilityState = next;
      docHub.dispatch('visibilitychange');
    },
    setReadyState(next: string) {
      readyState = next;
    },
  };
}

afterEach(() => {
  resetPwaRuntimeForTests();
  vi.restoreAllMocks();
});

describe('shouldEnablePwaRuntime', () => {
  it('allows secure HTTPS origins and localhost HTTP development origins', () => {
    expect(shouldEnablePwaRuntime(createFakeBrowserWindow().win)).toBe(true);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ protocol: 'http:', hostname: 'localhost' }).win,
      ),
    ).toBe(true);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ protocol: 'http:', hostname: '127.0.0.1' }).win,
      ),
    ).toBe(true);
    expect(
      shouldEnablePwaRuntime(createFakeBrowserWindow({ protocol: 'http:', hostname: '[::1]' }).win),
    ).toBe(true);
  });

  it('disables PWA runtime inside Android WebView, Apple WKWebView, and Tauri shells', () => {
    expect(
      shouldEnablePwaRuntime(createFakeBrowserWindow({ extra: { AndroidBridge: {} } }).win),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ extra: { __keyleafAndroidBridge: {} } }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(createFakeBrowserWindow({ extra: { __keyleafHostLink: {} } }).win),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({
          extra: { webkit: { messageHandlers: { keyleafHostLink: {} } } },
        }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({
          extra: { webkit: { messageHandlers: { keyleafHost: {} } } },
        }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(createFakeBrowserWindow({ extra: { __TAURI__: {} } }).win),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(createFakeBrowserWindow({ extra: { __TAURI_INTERNALS__: {} } }).win),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ extra: { __KEYLEAF_TAURI_HOST__: {} } }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ protocol: 'http:', hostname: 'tauri.localhost' }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ protocol: 'https:', hostname: 'tauri.localhost' }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ protocol: 'https:', hostname: 'sub.tauri.localhost' }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({
          protocol: 'https:',
          hostname: 'appassets.androidplatform.net',
        }).win,
      ),
    ).toBe(false);
  });

  it('disables PWA runtime on non-http(s), insecure non-localhost, webdriver, demo/mock, and DOM test harnesses', () => {
    expect(
      shouldEnablePwaRuntime(createFakeBrowserWindow({ protocol: 'file:', hostname: '' }).win),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ protocol: 'capacitor:', hostname: 'localhost' }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ protocol: 'tauri:', hostname: 'localhost' }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ protocol: 'http:', hostname: 'example.com' }).win,
      ),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(createFakeBrowserWindow({ isSecureContext: false }).win),
    ).toBe(false);
    expect(shouldEnablePwaRuntime(createFakeBrowserWindow({ webdriver: true }).win)).toBe(false);
    expect(shouldEnablePwaRuntime(createFakeBrowserWindow({ search: '?demo=1' }).win)).toBe(false);
    expect(
      shouldEnablePwaRuntime(createFakeBrowserWindow({ search: '?view=home&mock=1' }).win),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(createFakeBrowserWindow({ extra: { happyDOM: {} } }).win),
    ).toBe(false);
    expect(
      shouldEnablePwaRuntime(
        createFakeBrowserWindow({ userAgent: 'Mozilla/5.0 jsdom/24.0.0' }).win,
      ),
    ).toBe(false);
  });
});

describe('isStandalonePwa & detectPwaPlatform', () => {
  it('detects standalone display-mode and iOS navigator.standalone', () => {
    expect(isStandalonePwa(createFakeBrowserWindow().win)).toBe(false);
    expect(isStandalonePwa(createFakeBrowserWindow({ standaloneMedia: true }).win)).toBe(true);
    expect(isStandalonePwa(createFakeBrowserWindow({ standalone: true }).win)).toBe(true);
  });

  it('accurately classifies iOS Safari, iPadOS 13+ Safari, iOS third-party browsers, Android/Windows/other Chromium, and unsupported browsers', () => {
    // iPhone Safari
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
          maxTouchPoints: 5,
        }).win,
      ),
    ).toBe('ios-safari');

    // iPadOS 13+ Safari reports Macintosh UA + maxTouchPoints > 1
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
          platform: 'MacIntel',
          maxTouchPoints: 5,
        }).win,
      ),
    ).toBe('ios-safari');

    // Desktop macOS Safari (maxTouchPoints === 0) is NOT ios-safari
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
          platform: 'MacIntel',
          maxTouchPoints: 0,
        }).win,
      ),
    ).toBe('unsupported');

    // Touchscreen macOS Chrome/Edge/Firefox must NOT be misclassified as ios-safari
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          platform: 'MacIntel',
          maxTouchPoints: 5,
        }).win,
      ),
    ).toBe('chromium-other');
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
          platform: 'MacIntel',
          maxTouchPoints: 5,
        }).win,
      ),
    ).toBe('chromium-other');
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0',
          platform: 'MacIntel',
          maxTouchPoints: 5,
        }).win,
      ),
    ).toBe('unsupported');

    // Third-party iOS browsers (CriOS, FxiOS, EdgiOS)
    for (const token of ['CriOS/131.0', 'FxiOS/131.0', 'EdgiOS/131.0']) {
      expect(
        detectPwaPlatform(
          createFakeBrowserWindow({
            userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ${token} Mobile/15E148 Safari/604.1`,
            maxTouchPoints: 5,
          }).win,
        ),
      ).toBe('unsupported');
    }

    // Android Chrome & Edge
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        }).win,
      ),
    ).toBe('chromium-android');
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0',
        }).win,
      ),
    ).toBe('chromium-android');

    // Android WebView (; wv) excluded
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        }).win,
      ),
    ).toBe('unsupported');

    // Windows Chrome & Edge
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
        }).win,
      ),
    ).toBe('chromium-windows');

    // macOS / Linux Chrome
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        }).win,
      ),
    ).toBe('chromium-other');

    // Firefox desktop
    expect(
      detectPwaPlatform(
        createFakeBrowserWindow({
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
        }).win,
      ),
    ).toBe('unsupported');
  });
});

describe('initPwaRuntime — Service Worker registration, controlled updates & throttled checks', () => {
  it('registers ./sw.js with updateViaCache none after load, detects updatefound, skips waiting on applyPwaUpdate, reloads once, and throttles visibility updates', async () => {
    const swHub = createEventHub();
    const regHub = createEventHub();
    const workerHub = createEventHub();
    const postMessage = vi.fn();
    const update = vi.fn().mockResolvedValue(undefined);

    let workerState = 'installing';
    const installingWorker: ServiceWorkerLike = {
      get state() {
        return workerState;
      },
      postMessage,
      addEventListener: workerHub.addEventListener as ServiceWorkerLike['addEventListener'],
      removeEventListener: workerHub.removeEventListener as ServiceWorkerLike['removeEventListener'],
    };

    let waitingWorker: ServiceWorkerLike | null = null;
    const registration: ServiceWorkerRegistrationLike = {
      get waiting() {
        return waitingWorker;
      },
      get installing() {
        return installingWorker;
      },
      update,
      addEventListener: regHub.addEventListener as ServiceWorkerRegistrationLike['addEventListener'],
      removeEventListener:
        regHub.removeEventListener as ServiceWorkerRegistrationLike['removeEventListener'],
    };

    const register = vi.fn().mockResolvedValue(registration);
    let nowMs = 1_000_000;

    const env = createFakeBrowserWindow({
      readyState: 'loading',
      serviceWorker: {
        controller: { scriptURL: 'https://keyleaf.app/app/sw.js' },
        register,
        addEventListener: swHub.addEventListener as ServiceWorkerContainerLike['addEventListener'],
        removeEventListener: swHub.removeEventListener as ServiceWorkerContainerLike['removeEventListener'],
      },
    });

    const updates: boolean[] = [];
    subscribePwaUpdate((avail) => updates.push(avail));

    initPwaRuntime(env.win, { now: () => nowMs });
    expect(register).not.toHaveBeenCalled();

    // Window finishes loading -> registers ./sw.js with updateViaCache: 'none'
    env.dispatchWindowEvent('load');
    await Promise.resolve();
    await Promise.resolve();

    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(PWA_SERVICE_WORKER_PATH, { updateViaCache: 'none' });

    // Unrequested controllerchange (e.g. another tab or claim) must NOT reload
    swHub.dispatch('controllerchange');
    expect(env.reload).not.toHaveBeenCalled();

    // Visibility change before 30 min does NOT trigger registration.update()
    nowMs += PWA_UPDATE_CHECK_INTERVAL_MS - 1_000;
    env.setVisibilityState('hidden');
    env.setVisibilityState('visible');
    expect(update).not.toHaveBeenCalled();

    // Visibility change after >= 30 min triggers registration.update()
    nowMs += 2_000;
    env.setVisibilityState('visible');
    expect(update).toHaveBeenCalledTimes(1);

    // Immediate subsequent visibility toggle stays throttled
    env.setVisibilityState('visible');
    expect(update).toHaveBeenCalledTimes(1);

    // Update found -> installed notifies subscribers
    regHub.dispatch('updatefound');
    expect(isPwaUpdateAvailable()).toBe(false);
    expect(updates).toEqual([]);

    workerState = 'installed';
    waitingWorker = installingWorker;
    workerHub.dispatch('statechange');

    expect(isPwaUpdateAvailable()).toBe(true);
    expect(updates).toEqual([true]);

    // Late subscriber immediately receives updateAvailable = true
    const lateSpy = vi.fn();
    subscribePwaUpdate(lateSpy);
    expect(lateSpy).toHaveBeenCalledWith(true);

    // Applying update sends SKIP_WAITING and reloads strictly once on controllerchange
    expect(applyPwaUpdate()).toBe(true);
    expect(postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });

    swHub.dispatch('controllerchange');
    swHub.dispatch('controllerchange');
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(applyPwaUpdate()).toBe(false);
  });

  it('does not signal update on first-time SW install when controller is null, and skips SW entirely in native shells', async () => {
    const regHub = createEventHub();
    const workerHub = createEventHub();
    const register = vi.fn().mockResolvedValue({
      waiting: null,
      installing: {
        state: 'installed',
        postMessage: vi.fn(),
        addEventListener: workerHub.addEventListener,
        removeEventListener: workerHub.removeEventListener,
      },
      addEventListener: regHub.addEventListener,
      removeEventListener: regHub.removeEventListener,
    });

    const firstVisit = createFakeBrowserWindow({
      serviceWorker: { controller: null, register },
    });
    const spy = vi.fn();
    subscribePwaUpdate(spy);
    initPwaRuntime(firstVisit.win);
    await Promise.resolve();
    regHub.dispatch('updatefound');
    expect(isPwaUpdateAvailable()).toBe(false);
    expect(spy).not.toHaveBeenCalled();

    resetPwaRuntimeForTests();
    const nativeRegister = vi.fn();
    const nativeWin = createFakeBrowserWindow({
      extra: { __keyleafHostLink: {} },
      serviceWorker: { controller: null, register: nativeRegister },
    });
    initPwaRuntime(nativeWin.win);
    await Promise.resolve();
    expect(nativeRegister).not.toHaveBeenCalled();
    expect(getPwaInstallState().enabled).toBe(false);
  });

  it('reloads once when applyPwaUpdate is called after another tab already activated the waiting worker', async () => {
    const swHub = createEventHub();
    const postMessage = vi.fn();
    let workerState = 'installed';
    const worker: ServiceWorkerLike = {
      get state() {
        return workerState;
      },
      postMessage,
    };
    let currentWaiting: ServiceWorkerLike | null = worker;
    const registration: ServiceWorkerRegistrationLike = {
      get waiting() {
        return currentWaiting;
      },
      installing: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const env = createFakeBrowserWindow({
      serviceWorker: {
        controller: { scriptURL: 'https://keyleaf.app/app/sw.js' },
        register: vi.fn().mockResolvedValue(registration),
        addEventListener: swHub.addEventListener as ServiceWorkerContainerLike['addEventListener'],
        removeEventListener: swHub.removeEventListener as ServiceWorkerContainerLike['removeEventListener'],
      },
    });

    initPwaRuntime(env.win);
    await Promise.resolve();
    await Promise.resolve();
    expect(isPwaUpdateAvailable()).toBe(true);

    // Another tab triggers SKIP_WAITING while this tab is busy: waiting becomes null, worker activates,
    // controllerchange fires externally -> this tab MUST NOT auto-reload yet.
    currentWaiting = null;
    workerState = 'activated';
    swHub.dispatch('controllerchange');
    expect(env.reload).not.toHaveBeenCalled();

    // Later this tab's user clicks Reload -> applyPwaUpdate reloads directly once without stale SKIP_WAITING.
    expect(applyPwaUpdate()).toBe(true);
    expect(postMessage).not.toHaveBeenCalled();
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(applyPwaUpdate()).toBe(false);
  });
});

describe('install prompt controller & dismissal persistence', () => {
  it('captures beforeinstallprompt early, prompts install, clears on appinstalled, and handles storage failures safely', async () => {
    const env = createFakeBrowserWindow();
    initPwaRuntime(env.win);

    const states: PwaInstallState[] = [];
    const unsub = subscribePwaInstallState((s) => states.push(s));
    expect(states.at(-1)?.canPromptInstall).toBe(false);

    const preventDefault = vi.fn();
    const prompt = vi.fn().mockResolvedValue(undefined);
    const bipEvent = {
      type: 'beforeinstallprompt',
      preventDefault,
      prompt,
      userChoice: Promise.resolve({ outcome: 'accepted' as const }),
    } as unknown as BeforeInstallPromptEventLike;

    env.dispatchWindowEvent('beforeinstallprompt', bipEvent);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(getPwaInstallState().canPromptInstall).toBe(true);

    const outcome = await promptPwaInstall();
    expect(outcome).toBe('accepted');
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(getPwaInstallState().canPromptInstall).toBe(false);
    expect(getPwaInstallState().isInstalled).toBe(true);

    // Calling promptPwaInstall again returns unavailable
    expect(await promptPwaInstall()).toBe('unavailable');
    unsub();

    // Dismissal persists to localStorage
    resetPwaRuntimeForTests();
    const env2 = createFakeBrowserWindow();
    initPwaRuntime(env2.win);
    expect(getPwaInstallState().dismissed).toBe(false);
    dismissPwaInstallPrompt();
    expect(env2.storage.getItem(PWA_INSTALL_DISMISSED_KEY)).toBe('1');
    expect(getPwaInstallState().dismissed).toBe(true);

    // Safari Private Mode throwing localStorage does not crash and still dismisses in-session
    resetPwaRuntimeForTests();
    const throwingStorage = {
      getItem: () => {
        throw new Error('QuotaExceededError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const env3 = createFakeBrowserWindow({ localStorage: throwingStorage });
    initPwaRuntime(env3.win);
    expect(() => dismissPwaInstallPrompt()).not.toThrow();
    expect(getPwaInstallState().dismissed).toBe(true);

    // appinstalled clears deferred prompt and sets isInstalled
    resetPwaRuntimeForTests();
    const env4 = createFakeBrowserWindow();
    initPwaRuntime(env4.win);
    env4.dispatchWindowEvent('beforeinstallprompt', bipEvent);
    expect(getPwaInstallState().canPromptInstall).toBe(true);
    env4.dispatchWindowEvent('appinstalled');
    expect(getPwaInstallState().canPromptInstall).toBe(false);
    expect(getPwaInstallState().isInstalled).toBe(true);
  });
});

describe('createScreenKeepAwakeController', () => {
  it('acquires, re-acquires on visibility return, handles release during pending request, and no-ops when unsupported or native', async () => {
    let sentinelCount = 0;
    const releaseSpies: Array<ReturnType<typeof vi.fn>> = [];
    const sentinelHubs: Array<ReturnType<typeof createEventHub>> = [];

    const request = vi.fn(async () => {
      sentinelCount += 1;
      const hub = createEventHub();
      sentinelHubs.push(hub);
      let isReleased = false;
      const releaseFn = vi.fn(async () => {
        isReleased = true;
      });
      releaseSpies.push(releaseFn);
      const sentinel: WakeLockSentinelLike = {
        get released() {
          return isReleased;
        },
        release: releaseFn,
        addEventListener: hub.addEventListener as WakeLockSentinelLike['addEventListener'],
        removeEventListener: hub.removeEventListener as WakeLockSentinelLike['removeEventListener'],
      };
      return sentinel;
    });

    const env = createFakeBrowserWindow({ wakeLock: { request } });
    const controller = createScreenKeepAwakeController(env.win);

    expect(await controller.acquire()).toBe(true);
    expect(controller.isActive()).toBe(true);
    expect(request).toHaveBeenCalledWith('screen');

    // Browser releases sentinel when hidden; returning visible re-acquires automatically
    sentinelHubs[0]!.dispatch('release');
    expect(controller.isActive()).toBe(false);
    env.setVisibilityState('visible');
    await Promise.resolve();
    await Promise.resolve();
    expect(sentinelCount).toBe(2);
    expect(controller.isActive()).toBe(true);

    // Clean release
    await controller.release();
    expect(releaseSpies[1]).toHaveBeenCalledTimes(1);
    expect(controller.isActive()).toBe(false);

    // Visibility change after release does NOT re-acquire
    env.setVisibilityState('visible');
    await Promise.resolve();
    expect(sentinelCount).toBe(2);

    // Race condition: release() while request() is in flight immediately releases resolved sentinel
    let resolvePending!: (s: WakeLockSentinelLike) => void;
    const lateRelease = vi.fn().mockResolvedValue(undefined);
    const raceEnv = createFakeBrowserWindow({
      wakeLock: {
        request: () =>
          new Promise<WakeLockSentinelLike>((r) => {
            resolvePending = r;
          }),
      },
    });
    const raceCtrl = createScreenKeepAwakeController(raceEnv.win);
    const acquirePromise = raceCtrl.acquire();
    await raceCtrl.release();
    resolvePending({ released: false, release: lateRelease });
    expect(await acquirePromise).toBe(false);
    expect(lateRelease).toHaveBeenCalledTimes(1);

    // Unsupported browser & native shell gracefully no-op
    const unsupported = createScreenKeepAwakeController(createFakeBrowserWindow().win);
    expect(await unsupported.acquire()).toBe(false);
    const nativeCtrl = createScreenKeepAwakeController(
      createFakeBrowserWindow({ extra: { __TAURI__: {} }, wakeLock: { request } }).win,
    );
    expect(await nativeCtrl.acquire()).toBe(false);
  });
});

describe('consumePwaLaunchAction', () => {
  it('consumes allowlisted actions, strips action param via replaceState, preserves other params and hash, and ignores unknown values', () => {
    const envNew = createFakeBrowserWindow({
      pathname: '/app/',
      search: '?course=c1&action=new-lecture&lang=vi',
      hash: '#top',
    });
    expect(consumePwaLaunchAction(envNew.win)).toBe('new-lecture');
    expect(envNew.replaceState).toHaveBeenCalledWith(
      { from: 'test' },
      '',
      '/app/?course=c1&lang=vi#top',
    );

    const envLib = createFakeBrowserWindow({
      pathname: '/',
      search: '?action=library',
      hash: '',
    });
    expect(consumePwaLaunchAction(envLib.win)).toBe('library');
    expect(envLib.replaceState).toHaveBeenCalledWith({ from: 'test' }, '', '/');

    // Unknown or malicious values are ignored without calling replaceState
    for (const badSearch of [
      '?action=unknown',
      '?action=javascript:alert(1)',
      '?action=https://evil.example',
      '?view=home',
    ]) {
      const envBad = createFakeBrowserWindow({ pathname: '/app/', search: badSearch });
      expect(consumePwaLaunchAction(envBad.win)).toBeNull();
      expect(envBad.replaceState).not.toHaveBeenCalled();
    }

    // Collapses leading slashes/backslashes so replaceState stays strictly same-origin
    const envSlash = createFakeBrowserWindow({
      pathname: '//evil.example/app/',
      search: '?action=library',
    });
    expect(consumePwaLaunchAction(envSlash.win)).toBe('library');
    expect(envSlash.replaceState).toHaveBeenCalledWith({ from: 'test' }, '', '/evil.example/app/');

    // Native shells never consume PWA launch actions
    const envNative = createFakeBrowserWindow({
      pathname: '/app/',
      search: '?action=new-lecture',
      extra: { AndroidBridge: {} },
    });
    expect(consumePwaLaunchAction(envNative.win)).toBeNull();
    expect(envNative.replaceState).not.toHaveBeenCalled();

    const envTauriOrigin = createFakeBrowserWindow({
      hostname: 'tauri.localhost',
      pathname: '/',
      search: '?action=library',
    });
    expect(consumePwaLaunchAction(envTauriOrigin.win)).toBeNull();
    expect(envTauriOrigin.replaceState).not.toHaveBeenCalled();
  });

  it('subscribes to warm window.launchQueue shortcuts, deduplicates cold launch once, and rejects cross-origin or invalid URLs', () => {
    let consumer: ((params: LaunchParamsLike) => void) | null = null;
    const setConsumer = vi.fn((fn: (params: LaunchParamsLike) => void) => {
      consumer = fn;
    });
    const env = createFakeBrowserWindow({
      pathname: '/app/',
      search: '?action=new-lecture',
      launchQueue: { setConsumer },
    });

    // Cold launch consumed first
    expect(consumePwaLaunchAction(env.win)).toBe('new-lecture');

    const received: string[] = [];
    const unsub = subscribePwaLaunchActions((action) => received.push(action), env.win);
    expect(setConsumer).toHaveBeenCalledTimes(1);

    // Matching cold-launch echo delivered via launchQueue is deduplicated once
    consumer!({ targetURL: 'https://keyleaf.app/app/?action=new-lecture' });
    expect(received).toEqual([]);

    // Subsequent warm click on the same shortcut delivers cleanly
    consumer!({ targetURL: 'https://keyleaf.app/app/?action=new-lecture' });
    consumer!({ targetURL: 'https://keyleaf.app/app/?action=library' });
    expect(received).toEqual(['new-lecture', 'library']);

    // Cross-origin, credentialed, non-http(s), and non-allowlisted targetURLs are rejected
    consumer!({ targetURL: 'https://evil.example/app/?action=new-lecture' });
    consumer!({ targetURL: 'https://user:pass@keyleaf.app/app/?action=library' });
    consumer!({ targetURL: 'javascript:alert(1)' });
    consumer!({ targetURL: 'https://keyleaf.app/app/?action=delete-all' });
    expect(received).toEqual(['new-lecture', 'library']);

    unsub();

    // Native shells do not attach a launchQueue consumer
    const nativeSetConsumer = vi.fn();
    const nativeEnv = createFakeBrowserWindow({
      hostname: 'appassets.androidplatform.net',
      launchQueue: { setConsumer: nativeSetConsumer },
    });
    subscribePwaLaunchActions(vi.fn(), nativeEnv.win);
    expect(nativeSetConsumer).not.toHaveBeenCalled();
  });
});
