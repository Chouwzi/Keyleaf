export const PWA_INSTALL_DISMISSED_KEY = 'keyleaf:pwa:install-dismissed:v1';
export const PWA_UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
export const PWA_SERVICE_WORKER_PATH = './sw.js';

export type PwaPlatform =
  | 'ios-safari'
  | 'chromium-android'
  | 'chromium-windows'
  | 'chromium-other'
  | 'unsupported';

export type PwaLaunchAction = 'new-lecture' | 'library';
export type PwaInstallOutcome = 'accepted' | 'dismissed' | 'unavailable';

export interface BeforeInstallPromptEventLike extends Event {
  readonly platforms?: readonly string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
  prompt(): Promise<void>;
}

export interface PwaInstallState {
  readonly enabled: boolean;
  readonly platform: PwaPlatform;
  readonly isInstalled: boolean;
  readonly canPromptInstall: boolean;
  readonly isIosInstallable: boolean;
  readonly dismissed: boolean;
}

export interface ScreenKeepAwakeController {
  acquire(): Promise<boolean>;
  release(): Promise<void>;
  isActive(): boolean;
  dispose(): void;
}

export interface WakeLockSentinelLike {
  readonly released?: boolean;
  release(): Promise<void>;
  addEventListener?(type: 'release', listener: () => void): void;
  removeEventListener?(type: 'release', listener: () => void): void;
}

export interface ServiceWorkerLike {
  readonly state: string;
  postMessage(message: unknown): void;
  addEventListener?(type: 'statechange', listener: () => void): void;
  removeEventListener?(type: 'statechange', listener: () => void): void;
}

export interface ServiceWorkerRegistrationLike {
  readonly waiting?: ServiceWorkerLike | null;
  readonly installing?: ServiceWorkerLike | null;
  update?(): Promise<unknown> | unknown;
  addEventListener?(type: 'updatefound', listener: () => void): void;
  removeEventListener?(type: 'updatefound', listener: () => void): void;
}

export interface ServiceWorkerContainerLike {
  readonly controller?: unknown;
  register(
    scriptURL: string,
    options?: { updateViaCache?: 'imports' | 'all' | 'none'; scope?: string },
  ): Promise<ServiceWorkerRegistrationLike>;
  addEventListener?(type: 'controllerchange', listener: () => void): void;
  removeEventListener?(type: 'controllerchange', listener: () => void): void;
}

export interface MediaQueryListLike {
  readonly matches: boolean;
  addEventListener?(type: 'change', listener: () => void): void;
  removeEventListener?(type: 'change', listener: () => void): void;
}

export interface PwaDocumentLike {
  readonly readyState?: string;
  readonly visibilityState?: string;
  addEventListener?(type: 'visibilitychange', listener: () => void): void;
  removeEventListener?(type: 'visibilitychange', listener: () => void): void;
}

export interface PwaNavigatorLike {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
  readonly webdriver?: boolean;
  readonly standalone?: boolean;
  readonly serviceWorker?: ServiceWorkerContainerLike;
  readonly wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
}

export interface PwaLocationLike {
  readonly href?: string;
  readonly origin?: string;
  readonly protocol?: string;
  readonly hostname?: string;
  readonly pathname?: string;
  readonly search?: string;
  readonly hash?: string;
  reload?(): void;
}

export interface PwaHistoryLike {
  readonly state?: unknown;
  replaceState?(data: unknown, unused: string, url?: string | URL | null): void;
}

export interface LaunchParamsLike {
  readonly targetURL?: string;
}

export interface LaunchQueueLike {
  setConsumer(consumer: (launchParams: LaunchParamsLike) => void): void;
}

export interface PwaWindowLike {
  readonly AndroidBridge?: unknown;
  readonly __keyleafAndroidBridge?: unknown;
  readonly __keyleafHostLink?: unknown;
  readonly webkit?: {
    readonly messageHandlers?: {
      readonly keyleafHostLink?: unknown;
      readonly keyleafHost?: unknown;
    };
  };
  readonly __TAURI__?: unknown;
  readonly __TAURI_INTERNALS__?: unknown;
  readonly __KEYLEAF_TAURI_HOST__?: unknown;
  readonly happyDOM?: unknown;
  readonly isSecureContext?: boolean;
  readonly navigator?: PwaNavigatorLike;
  readonly location?: PwaLocationLike;
  readonly history?: PwaHistoryLike;
  readonly document?: PwaDocumentLike;
  readonly localStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  readonly launchQueue?: LaunchQueueLike;
  matchMedia?(query: string): MediaQueryListLike;
  addEventListener?(type: string, listener: (event: Event) => void): void;
  removeEventListener?(type: string, listener: (event: Event) => void): void;
}

export interface InitPwaRuntimeOptions {
  readonly now?: () => number;
}

const ALLOWED_PWA_LAUNCH_ACTIONS: ReadonlySet<PwaLaunchAction> = new Set([
  'new-lecture',
  'library',
]);

function resolveWindow(win?: PwaWindowLike | null): PwaWindowLike | null {
  if (win !== undefined) {
    return win;
  }
  return typeof window !== 'undefined' ? (window as unknown as PwaWindowLike) : null;
}

function isLocalhostHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (normalized === 'tauri.localhost' || normalized.endsWith('.tauri.localhost')) {
    return false;
  }
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === '::1' ||
    normalized.endsWith('.localhost')
  );
}

export function isNativeShellWindow(win?: PwaWindowLike | null): boolean {
  const target = resolveWindow(win);
  if (!target) return false;

  if (target.AndroidBridge || target.__keyleafAndroidBridge || target.__keyleafHostLink) {
    return true;
  }

  const messageHandlers = target.webkit?.messageHandlers;
  if (messageHandlers && (messageHandlers.keyleafHostLink || messageHandlers.keyleafHost)) {
    return true;
  }

  if (target.__TAURI__ || target.__TAURI_INTERNALS__ || target.__KEYLEAF_TAURI_HOST__) {
    return true;
  }

  const protocol = (target.location?.protocol ?? '').trim().toLowerCase();
  if (protocol === 'tauri:' || protocol === 'capacitor:') {
    return true;
  }

  const hostname = (target.location?.hostname ?? '').trim().toLowerCase();
  if (
    hostname === 'tauri.localhost' ||
    hostname.endsWith('.tauri.localhost') ||
    hostname === 'appassets.androidplatform.net'
  ) {
    return true;
  }

  return false;
}

export function shouldEnablePwaRuntime(win?: PwaWindowLike | null): boolean {
  const target = resolveWindow(win);
  if (!target) return false;

  if (isNativeShellWindow(target)) {
    return false;
  }

  if (target.happyDOM !== undefined) {
    return false;
  }

  const nav = target.navigator;
  if (nav?.webdriver === true) {
    return false;
  }

  const ua = nav?.userAgent ?? '';
  if (/happy-?dom|jsdom/i.test(ua)) {
    return false;
  }

  const loc = target.location;
  if (!loc) return false;

  const protocol = (loc.protocol ?? '').toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') {
    return false;
  }

  if (target.isSecureContext === false) {
    return false;
  }

  if (protocol === 'http:' && !isLocalhostHostname(loc.hostname ?? '')) {
    return false;
  }

  try {
    const params = new URLSearchParams(loc.search ?? '');
    if (params.get('demo') === '1' || params.get('mock') === '1') {
      return false;
    }
  } catch {
    return false;
  }

  return true;
}

export function isStandalonePwa(win?: PwaWindowLike | null): boolean {
  const target = resolveWindow(win);
  if (!target) return false;

  try {
    if (
      typeof target.matchMedia === 'function' &&
      target.matchMedia('(display-mode: standalone)')?.matches === true
    ) {
      return true;
    }
  } catch {
    // Ignore restricted matchMedia errors
  }

  return target.navigator?.standalone === true;
}

export function detectPwaPlatform(win?: PwaWindowLike | null): PwaPlatform {
  const target = resolveWindow(win);
  if (!target) return 'unsupported';

  const nav = target.navigator;
  const ua = nav?.userAgent ?? '';
  const platform = nav?.platform ?? '';
  const maxTouchPoints = typeof nav?.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0;

  if (!ua) return 'unsupported';

  const isDesktopBrowserEngine = /\b(?:Chrome|Chromium|SamsungBrowser|Firefox)\/|\bEdgA?\/|\bOPR\//i.test(
    ua,
  );
  const isExplicitIosUa = /iPhone|iPad|iPod/i.test(ua);
  const isIpadOsDesktopUa =
    !isExplicitIosUa &&
    !isDesktopBrowserEngine &&
    (/Macintosh/i.test(ua) || platform === 'MacIntel') &&
    maxTouchPoints > 1;

  if (isExplicitIosUa || isIpadOsDesktopUa) {
    const isThirdPartyIosBrowser =
      /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|YaBrowser|GSA|FBAN|FBAV|Instagram|Line\//i.test(ua) ||
      isDesktopBrowserEngine;
    return /Safari/i.test(ua) && !isThirdPartyIosBrowser ? 'ios-safari' : 'unsupported';
  }

  if (/;\s*wv\)/i.test(ua) || /Firefox/i.test(ua)) {
    return 'unsupported';
  }

  const isChromium = /\b(?:Chrome|Chromium|SamsungBrowser)\/|\bEdgA?\/|\bOPR\//i.test(ua);
  if (isChromium) {
    if (/Android/i.test(ua)) return 'chromium-android';
    if (/Windows/i.test(ua)) return 'chromium-windows';
    return 'chromium-other';
  }

  return 'unsupported';
}

function readInstallDismissedFlag(win?: PwaWindowLike | null): boolean {
  const target = resolveWindow(win);
  try {
    return target?.localStorage?.getItem(PWA_INSTALL_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeInstallDismissedFlag(win?: PwaWindowLike | null): void {
  const target = resolveWindow(win);
  try {
    target?.localStorage?.setItem(PWA_INSTALL_DISMISSED_KEY, '1');
  } catch {
    // Ignore Safari Private Mode / storage quota errors; in-session state still applies.
  }
}

let activeWin: PwaWindowLike | null = null;
let activeCleanup: (() => void) | null = null;
let deferredPrompt: BeforeInstallPromptEventLike | null = null;
let appInstalled = false;
let dismissedInSession = false;
let activeRegistration: ServiceWorkerRegistrationLike | null = null;
let waitingWorker: ServiceWorkerLike | null = null;
let updateAvailable = false;
let controllerUpdatedExternally = false;
let pendingUpdateReload = false;
let reloading = false;
let cachedInstallState: PwaInstallState | null = null;

const installListeners = new Set<(state: PwaInstallState) => void>();
const updateListeners = new Set<(available: boolean) => void>();

function computeInstallState(win?: PwaWindowLike | null): PwaInstallState {
  const target = win !== undefined ? win : activeWin ?? resolveWindow();
  const enabled = shouldEnablePwaRuntime(target);
  const platform = enabled ? detectPwaPlatform(target) : 'unsupported';
  const isInstalled = enabled && (isStandalonePwa(target) || appInstalled);
  const canPromptInstall = enabled && !isInstalled && deferredPrompt !== null;
  const isIosInstallable = enabled && !isInstalled && platform === 'ios-safari';
  const dismissed = dismissedInSession || readInstallDismissedFlag(target);
  return {
    enabled,
    platform,
    isInstalled,
    canPromptInstall,
    isIosInstallable,
    dismissed,
  };
}

function areInstallStatesEqual(a: PwaInstallState | null, b: PwaInstallState): boolean {
  return (
    a !== null &&
    a.enabled === b.enabled &&
    a.platform === b.platform &&
    a.isInstalled === b.isInstalled &&
    a.canPromptInstall === b.canPromptInstall &&
    a.isIosInstallable === b.isIosInstallable &&
    a.dismissed === b.dismissed
  );
}

function syncAndNotifyInstallState(forceNotify = false): PwaInstallState {
  const next = computeInstallState();
  if (!forceNotify && areInstallStatesEqual(cachedInstallState, next)) {
    return cachedInstallState!;
  }
  cachedInstallState = next;
  for (const listener of installListeners) {
    try {
      listener(next);
    } catch {
      // Isolate subscriber errors
    }
  }
  return next;
}

function notifyUpdateListeners(): void {
  for (const listener of updateListeners) {
    try {
      listener(updateAvailable);
    } catch {
      // Isolate subscriber errors
    }
  }
}

export function getPwaInstallState(win?: PwaWindowLike | null): PwaInstallState {
  if (win !== undefined) {
    return computeInstallState(win);
  }
  const next = computeInstallState();
  if (!areInstallStatesEqual(cachedInstallState, next)) {
    cachedInstallState = next;
  }
  return cachedInstallState!;
}

export function isPwaUpdateAvailable(): boolean {
  return updateAvailable;
}

export function subscribePwaInstallState(listener: (state: PwaInstallState) => void): () => void {
  installListeners.add(listener);
  try {
    listener(getPwaInstallState());
  } catch {
    // Isolate initial subscriber error
  }
  return () => {
    installListeners.delete(listener);
  };
}

export function subscribePwaUpdate(listener: (available: boolean) => void): () => void {
  updateListeners.add(listener);
  if (updateAvailable) {
    try {
      listener(true);
    } catch {
      // Isolate initial subscriber error
    }
  }
  return () => {
    updateListeners.delete(listener);
  };
}

export async function promptPwaInstall(): Promise<PwaInstallOutcome> {
  const promptEvent = deferredPrompt;
  if (!promptEvent) {
    return 'unavailable';
  }
  deferredPrompt = null;
  syncAndNotifyInstallState();

  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice?.outcome === 'accepted') {
      appInstalled = true;
      syncAndNotifyInstallState();
      return 'accepted';
    }
    return 'dismissed';
  } catch {
    return 'unavailable';
  }
}

export function dismissPwaInstallPrompt(win?: PwaWindowLike | null): void {
  dismissedInSession = true;
  writeInstallDismissedFlag(win !== undefined ? win : activeWin ?? resolveWindow());
  syncAndNotifyInstallState();
}

function triggerSingleReload(target: PwaWindowLike | null): boolean {
  if (reloading) return false;
  reloading = true;
  pendingUpdateReload = false;
  try {
    target?.location?.reload?.();
  } catch {
    // Ignore restricted reload failures
  }
  return true;
}

export function applyPwaUpdate(): boolean {
  if (reloading) return false;
  const activeWaiting = activeRegistration?.waiting ?? null;
  if (
    activeWaiting &&
    activeWaiting.state !== 'activated' &&
    activeWaiting.state !== 'activating' &&
    activeWaiting.state !== 'redundant' &&
    typeof activeWaiting.postMessage === 'function'
  ) {
    pendingUpdateReload = true;
    try {
      activeWaiting.postMessage({ type: 'SKIP_WAITING' });
      return true;
    } catch {
      pendingUpdateReload = false;
      return false;
    }
  }

  if (
    controllerUpdatedExternally ||
    waitingWorker?.state === 'activated' ||
    waitingWorker?.state === 'activating'
  ) {
    return triggerSingleReload(activeWin);
  }

  if (
    waitingWorker &&
    waitingWorker.state !== 'redundant' &&
    typeof waitingWorker.postMessage === 'function'
  ) {
    pendingUpdateReload = true;
    try {
      waitingWorker.postMessage({ type: 'SKIP_WAITING' });
      return true;
    } catch {
      pendingUpdateReload = false;
      return false;
    }
  }

  return false;
}

export function initPwaRuntime(
  win?: PwaWindowLike | null,
  options?: InitPwaRuntimeOptions,
): () => void {
  const targetWin = resolveWindow(win);
  if (activeWin && targetWin && activeWin === targetWin && activeCleanup) {
    return activeCleanup;
  }

  if (activeCleanup) {
    activeCleanup();
  }

  deferredPrompt = null;
  appInstalled = false;
  dismissedInSession = false;
  activeRegistration = null;
  waitingWorker = null;
  updateAvailable = false;
  controllerUpdatedExternally = false;
  pendingUpdateReload = false;
  reloading = false;
  cachedInstallState = null;
  activeWin = targetWin;

  if (!targetWin || !shouldEnablePwaRuntime(targetWin)) {
    syncAndNotifyInstallState();
    const noopCleanup = () => {
      if (activeWin === targetWin) {
        activeWin = null;
        activeCleanup = null;
        cachedInstallState = null;
      }
    };
    activeCleanup = noopCleanup;
    return noopCleanup;
  }

  let disposed = false;
  const teardowns: Array<() => void> = [];

  syncAndNotifyInstallState();

  const onBeforeInstallPrompt = (event: Event) => {
    if (disposed) return;
    const promptEvent = event as BeforeInstallPromptEventLike;
    if (typeof promptEvent.preventDefault === 'function') {
      promptEvent.preventDefault();
    }
    deferredPrompt = promptEvent;
    syncAndNotifyInstallState();
  };
  targetWin.addEventListener?.('beforeinstallprompt', onBeforeInstallPrompt);
  teardowns.push(() => targetWin.removeEventListener?.('beforeinstallprompt', onBeforeInstallPrompt));

  const onAppInstalled = () => {
    if (disposed) return;
    deferredPrompt = null;
    appInstalled = true;
    syncAndNotifyInstallState();
  };
  targetWin.addEventListener?.('appinstalled', onAppInstalled);
  teardowns.push(() => targetWin.removeEventListener?.('appinstalled', onAppInstalled));

  try {
    const standaloneQuery = targetWin.matchMedia?.('(display-mode: standalone)');
    if (standaloneQuery && typeof standaloneQuery.addEventListener === 'function') {
      const onDisplayModeChange = () => {
        if (disposed) return;
        if (standaloneQuery.matches) {
          deferredPrompt = null;
        }
        syncAndNotifyInstallState();
      };
      standaloneQuery.addEventListener('change', onDisplayModeChange);
      teardowns.push(() => standaloneQuery.removeEventListener?.('change', onDisplayModeChange));
    }
  } catch {
    // Ignore restricted matchMedia implementations
  }

  const swContainer = targetWin.navigator?.serviceWorker;
  if (swContainer && typeof swContainer.register === 'function') {
    const nowFn = options?.now ?? (() => Date.now());
    let lastUpdateCheckAt = 0;

    const markUpdateAvailable = () => {
      if (disposed || updateAvailable) return;
      updateAvailable = true;
      notifyUpdateListeners();
    };

    const onControllerChange = () => {
      if (disposed) return;
      if (pendingUpdateReload) {
        triggerSingleReload(targetWin);
        return;
      }
      if (updateAvailable) {
        controllerUpdatedExternally = true;
      }
    };
    swContainer.addEventListener?.('controllerchange', onControllerChange);
    teardowns.push(() => swContainer.removeEventListener?.('controllerchange', onControllerChange));

    const onVisibilityChange = () => {
      if (disposed) return;
      if (targetWin.document?.visibilityState !== 'visible') return;
      if (!activeRegistration || typeof activeRegistration.update !== 'function') return;
      const now = nowFn();
      if (now - lastUpdateCheckAt < PWA_UPDATE_CHECK_INTERVAL_MS) return;
      lastUpdateCheckAt = now;
      try {
        void Promise.resolve(activeRegistration.update()).catch(() => undefined);
      } catch {
        // Ignore transient update check failures
      }
    };
    targetWin.document?.addEventListener?.('visibilitychange', onVisibilityChange);
    teardowns.push(() =>
      targetWin.document?.removeEventListener?.('visibilitychange', onVisibilityChange),
    );

    const attachRegistration = (registration: ServiceWorkerRegistrationLike) => {
      if (disposed) return;
      activeRegistration = registration;
      lastUpdateCheckAt = nowFn();

      if (registration.waiting && swContainer.controller) {
        waitingWorker = registration.waiting;
        markUpdateAvailable();
      }

      const onUpdateFound = () => {
        if (disposed) return;
        const installing = registration.installing;
        if (!installing) return;
        const checkInstalled = () => {
          if (disposed) return;
          if (installing.state === 'installed' && swContainer.controller) {
            waitingWorker = registration.waiting ?? installing;
            markUpdateAvailable();
          }
        };
        checkInstalled();
        installing.addEventListener?.('statechange', checkInstalled);
        teardowns.push(() => installing.removeEventListener?.('statechange', checkInstalled));
      };
      registration.addEventListener?.('updatefound', onUpdateFound);
      teardowns.push(() => registration.removeEventListener?.('updatefound', onUpdateFound));
    };

    const registerServiceWorker = () => {
      if (disposed) return;
      try {
        void Promise.resolve(
          swContainer.register(PWA_SERVICE_WORKER_PATH, { updateViaCache: 'none' }),
        )
          .then((registration) => {
            if (registration) {
              attachRegistration(registration);
            }
          })
          .catch(() => undefined);
      } catch {
        // Ignore registration errors in restricted browser modes
      }
    };

    if (targetWin.document?.readyState === 'complete') {
      registerServiceWorker();
    } else {
      const onLoad = () => {
        targetWin.removeEventListener?.('load', onLoad);
        registerServiceWorker();
      };
      targetWin.addEventListener?.('load', onLoad);
      teardowns.push(() => targetWin.removeEventListener?.('load', onLoad));
    }
  }

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    for (let i = teardowns.length - 1; i >= 0; i -= 1) {
      try {
        teardowns[i]!();
      } catch {
        // Ignore teardown failures
      }
    }
    teardowns.length = 0;
    if (activeWin === targetWin) {
      activeWin = null;
      activeCleanup = null;
      deferredPrompt = null;
      appInstalled = false;
      dismissedInSession = false;
      activeRegistration = null;
      waitingWorker = null;
      updateAvailable = false;
      controllerUpdatedExternally = false;
      pendingUpdateReload = false;
      reloading = false;
      cachedInstallState = null;
    }
  };

  activeCleanup = cleanup;
  return cleanup;
}

export function resetPwaRuntimeForTests(): void {
  activeCleanup?.();
  activeWin = null;
  activeCleanup = null;
  deferredPrompt = null;
  appInstalled = false;
  dismissedInSession = false;
  activeRegistration = null;
  waitingWorker = null;
  updateAvailable = false;
  controllerUpdatedExternally = false;
  pendingUpdateReload = false;
  reloading = false;
  cachedInstallState = null;
  installListeners.clear();
  updateListeners.clear();
  coldLaunchDedupeByWindow = new WeakMap();
  launchQueueStateByWindow = new WeakMap();
}

export function createScreenKeepAwakeController(
  win?: PwaWindowLike | null,
): ScreenKeepAwakeController {
  const target = resolveWindow(win);
  if (!target || isNativeShellWindow(target)) {
    return {
      acquire: async () => false,
      release: async () => undefined,
      isActive: () => false,
      dispose: () => undefined,
    };
  }

  let desired = false;
  let disposed = false;
  let sentinel: WakeLockSentinelLike | null = null;
  let visibilityAttached = false;
  let inFlight: Promise<boolean> | null = null;

  const onSentinelRelease = () => {
    sentinel = null;
  };

  const detachVisibility = () => {
    if (!visibilityAttached) return;
    visibilityAttached = false;
    target.document?.removeEventListener?.('visibilitychange', onVisibilityChange);
  };

  const attachVisibility = () => {
    if (visibilityAttached || disposed) return;
    if (typeof target.document?.addEventListener !== 'function') return;
    visibilityAttached = true;
    target.document.addEventListener('visibilitychange', onVisibilityChange);
  };

  const requestKeepAwake = async (): Promise<boolean> => {
    if (disposed || !desired) return false;
    if (sentinel && sentinel.released !== true) return true;
    if (target.document?.visibilityState === 'hidden') return false;

    const api = target.navigator?.wakeLock;
    if (!api || typeof api.request !== 'function') {
      return false;
    }

    if (inFlight) {
      return inFlight;
    }

    const requestPromise = (async (): Promise<boolean> => {
      try {
        const nextSentinel = await api.request('screen');
        if (disposed || !desired) {
          await nextSentinel.release().catch(() => undefined);
          return false;
        }
        sentinel = nextSentinel;
        nextSentinel.addEventListener?.('release', onSentinelRelease);
        return true;
      } catch {
        return false;
      } finally {
        inFlight = null;
      }
    })();

    inFlight = requestPromise;
    return requestPromise;
  };

  const onVisibilityChange = () => {
    if (disposed || !desired) return;
    if (target.document?.visibilityState === 'visible' && (!sentinel || sentinel.released)) {
      void requestKeepAwake();
    }
  };

  const releaseSentinel = async (): Promise<void> => {
    const current = sentinel;
    sentinel = null;
    if (!current) return;
    current.removeEventListener?.('release', onSentinelRelease);
    try {
      await current.release();
    } catch {
      // Ignore already-released errors
    }
  };

  return {
    async acquire(): Promise<boolean> {
      if (disposed) return false;
      desired = true;
      attachVisibility();
      return requestKeepAwake();
    },
    async release(): Promise<void> {
      desired = false;
      detachVisibility();
      await releaseSentinel();
    },
    isActive(): boolean {
      return !disposed && desired && sentinel !== null && sentinel.released !== true;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      desired = false;
      detachVisibility();
      void releaseSentinel();
    },
  };
}

interface ColdLaunchDedupeRecord {
  readonly action: PwaLaunchAction;
  readonly originPathname: string;
}

interface LaunchQueueWindowState {
  readonly listeners: Set<(action: PwaLaunchAction) => void>;
  consumerAttached: boolean;
  bufferedAction: PwaLaunchAction | null;
}

let coldLaunchDedupeByWindow = new WeakMap<PwaWindowLike, ColdLaunchDedupeRecord>();
let launchQueueStateByWindow = new WeakMap<PwaWindowLike, LaunchQueueWindowState>();

function resolveWindowOrigin(loc: PwaLocationLike | undefined): string | null {
  if (!loc) return null;
  if (loc.origin && loc.origin !== 'null') {
    return loc.origin;
  }
  const protocol = (loc.protocol ?? '').trim().toLowerCase();
  const hostname = (loc.hostname ?? '').trim();
  if ((protocol === 'https:' || protocol === 'http:') && hostname) {
    return `${protocol}//${hostname}`;
  }
  return null;
}

function normalizePathname(rawPath: string | undefined): string {
  const path = rawPath && rawPath.length > 0 ? rawPath : '/';
  return `/${path.replace(/^[\\/]+/, '')}`;
}

function parseAllowlistedAction(rawAction: string | null): PwaLaunchAction | null {
  if (rawAction === null) return null;
  const normalized = rawAction.trim().toLowerCase();
  return ALLOWED_PWA_LAUNCH_ACTIONS.has(normalized as PwaLaunchAction)
    ? (normalized as PwaLaunchAction)
    : null;
}

function parseLaunchActionFromTargetUrl(
  targetUrl: string | undefined,
  expectedOrigin: string | null,
): { action: PwaLaunchAction; originPathname: string } | null {
  if (!targetUrl || !expectedOrigin) return null;
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.origin !== expectedOrigin) return null;

  const action = parseAllowlistedAction(parsed.searchParams.get('action'));
  if (!action) return null;

  return {
    action,
    originPathname: `${parsed.origin}${normalizePathname(parsed.pathname)}`,
  };
}

export function consumePwaLaunchAction(win?: PwaWindowLike | null): PwaLaunchAction | null {
  const target = resolveWindow(win);
  if (!target || isNativeShellWindow(target)) return null;

  const loc = target.location;
  if (!loc) return null;

  const rawSearch = loc.search ?? '';
  if (!rawSearch) return null;

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(rawSearch);
  } catch {
    return null;
  }

  const action = parseAllowlistedAction(params.get('action'));
  if (!action) return null;

  const safePathname = normalizePathname(loc.pathname);
  const origin = resolveWindowOrigin(loc);
  if (origin) {
    coldLaunchDedupeByWindow.set(target, {
      action,
      originPathname: `${origin}${safePathname}`,
    });
  }

  params.delete('action');

  try {
    const remainingSearch = params.toString();
    const rawHash = loc.hash ?? '';
    const safeHash = rawHash.startsWith('#') ? rawHash : '';
    const nextRelativeUrl = `${safePathname}${remainingSearch ? `?${remainingSearch}` : ''}${safeHash}`;
    target.history?.replaceState?.(target.history.state ?? null, '', nextRelativeUrl);
  } catch {
    // Ignore history restrictions in opaque or sandboxed origins
  }

  return action;
}

export function subscribePwaLaunchActions(
  listener: (action: PwaLaunchAction) => void,
  win?: PwaWindowLike | null,
): () => void {
  const target = resolveWindow(win);
  if (!target || isNativeShellWindow(target)) {
    return () => undefined;
  }

  const queue = target.launchQueue;
  if (!queue || typeof queue.setConsumer !== 'function') {
    return () => undefined;
  }

  let state = launchQueueStateByWindow.get(target);
  if (!state) {
    state = {
      listeners: new Set(),
      consumerAttached: false,
      bufferedAction: null,
    };
    launchQueueStateByWindow.set(target, state);
  }

  state.listeners.add(listener);

  if (state.bufferedAction !== null) {
    const queued = state.bufferedAction;
    state.bufferedAction = null;
    try {
      listener(queued);
    } catch {
      // Isolate listener errors
    }
  }

  if (!state.consumerAttached) {
    state.consumerAttached = true;
    const windowState = state;
    try {
      queue.setConsumer((launchParams) => {
        const parsed = parseLaunchActionFromTargetUrl(
          launchParams?.targetURL,
          resolveWindowOrigin(target.location),
        );
        if (!parsed) return;

        const coldDedupe = coldLaunchDedupeByWindow.get(target);
        if (coldDedupe) {
          coldLaunchDedupeByWindow.delete(target);
          if (
            coldDedupe.action === parsed.action &&
            coldDedupe.originPathname === parsed.originPathname
          ) {
            return;
          }
        }

        if (windowState.listeners.size === 0) {
          windowState.bufferedAction = parsed.action;
          return;
        }
        for (const activeListener of windowState.listeners) {
          try {
            activeListener(parsed.action);
          } catch {
            // Isolate listener errors
          }
        }
      });
    } catch {
      windowState.consumerAttached = false;
    }
  }

  return () => {
    state?.listeners.delete(listener);
  };
}
