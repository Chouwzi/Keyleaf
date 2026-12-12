import { BaseRpcHostLink, type RpcOutboundTransport } from './rpcHostLinkSupport';

export const TAURI_INTERNALS_GLOBAL = '__TAURI_INTERNALS__';
export const KEYLEAF_TAURI_HOST_GLOBAL = '__KEYLEAF_TAURI_HOST__';
/** Push sink for Tauri v2 Channel / webview.eval frame delivery when global __TAURI__.event.listen is unavailable. */
export const TAURI_HOST_LINK_RECEIVE_GLOBAL = '__keyleafTauriHostLinkReceive';
export const TAURI_HOST_INTENT_COMMAND = 'host_intent';
export const TAURI_HOST_FRAME_EVENT = 'keyleaf://host-frame';

const GENERIC_DESKTOP_ERROR_MESSAGE = 'The desktop app could not complete that action. Please try again.';

export type TauriInvokeFn = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
export type TauriUnlistenFn = () => void | Promise<void>;
export interface TauriEventPayload {
  event?: string;
  id?: number;
  payload: unknown;
}
export type TauriListenFn = (
  event: string,
  handler: (event: TauriEventPayload | unknown) => void,
) => TauriUnlistenFn | Promise<TauriUnlistenFn>;

export interface TauriHostBridge {
  invoke: TauriInvokeFn;
  listen?: TauriListenFn;
}

export interface TauriHostLinkOptions {
  targetWindow?: Window;
  invoke?: TauriInvokeFn;
  listen?: TauriListenFn;
  commandName?: string;
  eventName?: string;
  autoSendReady?: boolean;
  initialAnchorBlockId?: string | null;
}

function resolveTauriListen(win: Window, candidate: unknown): TauriListenFn | undefined {
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof (candidate as { listen?: unknown }).listen === 'function'
  ) {
    const obj = candidate as { listen: TauriListenFn };
    return obj.listen.bind(obj);
  }

  const tauriGlobal = (win as unknown as { __TAURI__?: unknown }).__TAURI__;
  if (typeof tauriGlobal === 'object' && tauriGlobal !== null) {
    const eventApi = (tauriGlobal as { event?: unknown }).event;
    if (
      typeof eventApi === 'object' &&
      eventApi !== null &&
      typeof (eventApi as { listen?: unknown }).listen === 'function'
    ) {
      const obj = eventApi as { listen: TauriListenFn };
      return obj.listen.bind(obj);
    }
  }
  return undefined;
}

export function getTauriHostBridge(targetWindow?: Window): TauriHostBridge | null {
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return null;
  const rec = win as unknown as Record<string, unknown>;

  for (const key of [KEYLEAF_TAURI_HOST_GLOBAL, TAURI_INTERNALS_GLOBAL] as const) {
    const candidate = rec[key];
    if (
      typeof candidate === 'object' &&
      candidate !== null &&
      typeof (candidate as { invoke?: unknown }).invoke === 'function'
    ) {
      const obj = candidate as { invoke: TauriInvokeFn };
      return {
        invoke: obj.invoke.bind(obj),
        listen: resolveTauriListen(win, candidate),
      };
    }
  }

  return null;
}

export function hasTauriHostLink(targetWindow?: Window): boolean {
  return getTauriHostBridge(targetWindow) !== null;
}

function unwrapTauriEventPayload(rawEvent: unknown): unknown {
  if (
    typeof rawEvent === 'object' &&
    rawEvent !== null &&
    !('frame' in rawEvent) &&
    'payload' in rawEvent
  ) {
    return (rawEvent as { payload: unknown }).payload;
  }
  return rawEvent;
}

export class TauriHostLink extends BaseRpcHostLink {
  private readonly injectedInvoke: TauriInvokeFn | undefined;
  private readonly injectedListen: TauriListenFn | undefined;
  private readonly commandName: string;
  private readonly eventName: string;
  private unlistenEvent: TauriUnlistenFn | null = null;
  private eventAttached = false;

  constructor(options: TauriHostLinkOptions = {}) {
    super({
      targetWindow: options.targetWindow,
      autoSendReady: options.autoSendReady,
      initialAnchorBlockId: options.initialAnchorBlockId,
      receiveGlobalKey: TAURI_HOST_LINK_RECEIVE_GLOBAL,
      readyIdPrefix: 'tauri_ready',
      genericErrorMessage: GENERIC_DESKTOP_ERROR_MESSAGE,
    });
    this.injectedInvoke = options.invoke;
    this.injectedListen = options.listen;
    this.commandName = options.commandName ?? TAURI_HOST_INTENT_COMMAND;
    this.eventName = options.eventName ?? TAURI_HOST_FRAME_EVENT;
  }

  protected override resolveTransport(): RpcOutboundTransport | null {
    const invoke = this.injectedInvoke ?? getTauriHostBridge(this.win)?.invoke ?? null;
    if (!invoke) return null;
    return (serialized: string) => invoke(this.commandName, { frame: serialized });
  }

  protected override onStart(): void {
    this.attachEventListener();
  }

  protected override onBeforeSendWithTransport(): void {
    if (!this.eventAttached) {
      this.attachEventListener();
    }
  }

  protected override onDispose(): void {
    this.detachEventListener();
  }

  private resolveListen(): TauriListenFn | null {
    if (this.injectedListen) return this.injectedListen;
    return getTauriHostBridge(this.win)?.listen ?? null;
  }

  private attachEventListener(): void {
    if (this.eventAttached) return;
    const listen = this.resolveListen();
    if (!listen) return;

    this.eventAttached = true;
    const gen = this.lifecycleGeneration;
    const scopedHandler = (rawEvent: TauriEventPayload | unknown): void => {
      if (this.disposed || this.lifecycleGeneration !== gen) return;
      this.emitRawFrame(unwrapTauriEventPayload(rawEvent));
    };

    let maybeUnlisten: TauriUnlistenFn | Promise<TauriUnlistenFn>;
    try {
      maybeUnlisten = listen(this.eventName, scopedHandler);
    } catch {
      this.eventAttached = false;
      return;
    }

    if (typeof maybeUnlisten === 'function') {
      if (this.disposed || this.lifecycleGeneration !== gen) {
        void this.safeCallUnlisten(maybeUnlisten);
      } else {
        this.unlistenEvent = maybeUnlisten;
      }
      return;
    }

    void this.awaitUnlisten(maybeUnlisten, gen);
  }

  private async awaitUnlisten(pending: Promise<TauriUnlistenFn>, gen: number): Promise<void> {
    try {
      const unlisten = await pending;
      if (typeof unlisten !== 'function') return;
      if (this.disposed || this.lifecycleGeneration !== gen) {
        void this.safeCallUnlisten(unlisten);
        return;
      }
      this.unlistenEvent = unlisten;
    } catch {
      if (this.lifecycleGeneration === gen) {
        this.eventAttached = false;
      }
    }
  }

  private detachEventListener(): void {
    this.eventAttached = false;
    const unlisten = this.unlistenEvent;
    this.unlistenEvent = null;
    if (unlisten) {
      void this.safeCallUnlisten(unlisten);
    }
  }

  private async safeCallUnlisten(unlisten: TauriUnlistenFn): Promise<void> {
    try {
      await unlisten();
    } catch {
      // Ignore teardown errors from native event unregistration
    }
  }
}
