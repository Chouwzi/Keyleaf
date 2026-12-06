import {
  createIntentRequest,
  parseHostToWebFrame,
  type HostLink,
  type HostToWebFrame,
  type IntentOp,
  type IntentReply,
  type IntentRequest,
} from './hostLink';

export const TAURI_INTERNALS_GLOBAL = '__TAURI_INTERNALS__';
export const KEYLEAF_TAURI_HOST_GLOBAL = '__KEYLEAF_TAURI_HOST__';
/** Push sink for Tauri v2 Channel / webview.eval frame delivery when global __TAURI__.event.listen is unavailable. */
export const TAURI_HOST_LINK_RECEIVE_GLOBAL = '__keyleafTauriHostLinkReceive';
export const TAURI_HOST_INTENT_COMMAND = 'host_intent';
export const TAURI_HOST_FRAME_EVENT = 'keyleaf://host-frame';

const MAX_PENDING_OUTBOUND = 256;
const GENERIC_DESKTOP_ERROR_MESSAGE = 'The desktop app could not complete that action. Please try again.';

const KEYLEAF_TAURI_OWNED = Symbol('keyleafTauriHostLinkReceiveOwned');
const KEYLEAF_TAURI_PREV = Symbol('keyleafTauriHostLinkReceivePrev');

type OwnedReceiveCallback = ((raw: unknown) => void) & {
  [KEYLEAF_TAURI_OWNED]?: true;
  [KEYLEAF_TAURI_PREV]?: unknown;
};

interface QueuedOutboundFrame {
  intentId: string;
  op: IntentOp;
  serialized: string;
}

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

export class TauriHostLink implements HostLink {
  private readonly win: Window | undefined;
  private readonly injectedInvoke: TauriInvokeFn | undefined;
  private readonly injectedListen: TauriListenFn | undefined;
  private readonly commandName: string;
  private readonly eventName: string;
  private readonly autoSendReady: boolean;
  private readonly initialAnchorBlockId: string | null;
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly pendingOutbound: QueuedOutboundFrame[] = [];
  private readonly receiveSink: OwnedReceiveCallback;
  private unlistenEvent: TauriUnlistenFn | null = null;
  private eventAttached = false;
  private started = false;
  private disposed = false;
  private lifecycleGeneration = 0;
  private readySeq = 0;

  constructor(options: TauriHostLinkOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.injectedInvoke = options.invoke;
    this.injectedListen = options.listen;
    this.commandName = options.commandName ?? TAURI_HOST_INTENT_COMMAND;
    this.eventName = options.eventName ?? TAURI_HOST_FRAME_EVENT;
    this.autoSendReady = options.autoSendReady ?? true;
    this.initialAnchorBlockId = options.initialAnchorBlockId ?? null;

    const sink: OwnedReceiveCallback = (raw: unknown): void => {
      if (this.disposed) return;
      const parsed = parseHostToWebFrame(raw);
      if (!parsed) return;
      this.emit(parsed);
    };
    sink[KEYLEAF_TAURI_OWNED] = true;
    this.receiveSink = sink;
  }

  start(): void {
    if (this.started && !this.disposed) return;
    this.disposed = false;
    this.started = true;
    this.lifecycleGeneration += 1;

    this.installReceiveSink();
    this.attachEventListener();

    const invoke = this.resolveInvoke();
    if (invoke) {
      const flushedReady = this.pendingOutbound.some((item) => item.op === 'notebook.ready');
      this.flushPendingOutbound(invoke);
      if (this.autoSendReady && !flushedReady) {
        const readyFrame = createIntentRequest(
          'notebook.ready',
          { anchorBlockId: this.initialAnchorBlockId },
          `tauri_ready_${++this.readySeq}`,
        );
        this.dispatchOutbound(invoke, {
          intentId: readyFrame.intentId,
          op: readyFrame.op,
          serialized: JSON.stringify(readyFrame),
        });
      }
    }
  }

  send(frame: IntentRequest): void {
    if (this.disposed) return;
    const item: QueuedOutboundFrame = {
      intentId: frame.intentId,
      op: frame.op,
      serialized: JSON.stringify(frame),
    };
    const invoke = this.started ? this.resolveInvoke() : null;
    if (invoke && this.started) {
      if (!this.eventAttached) {
        this.attachEventListener();
      }
      this.flushPendingOutbound(invoke);
      this.dispatchOutbound(invoke, item);
      return;
    }
    if (this.pendingOutbound.length >= MAX_PENDING_OUTBOUND) {
      this.pendingOutbound.shift();
    }
    this.pendingOutbound.push(item);
  }

  subscribe(listener: (frame: HostToWebFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.lifecycleGeneration += 1;

    this.uninstallReceiveSink();
    this.detachEventListener();
    this.pendingOutbound.length = 0;
    this.listeners.clear();
  }

  private resolveInvoke(): TauriInvokeFn | null {
    if (this.injectedInvoke) return this.injectedInvoke;
    return getTauriHostBridge(this.win)?.invoke ?? null;
  }

  private resolveListen(): TauriListenFn | null {
    if (this.injectedListen) return this.injectedListen;
    return getTauriHostBridge(this.win)?.listen ?? null;
  }

  private installReceiveSink(): void {
    if (!this.win) return;
    const rec = this.win as unknown as Record<string, unknown>;
    const existing = rec[TAURI_HOST_LINK_RECEIVE_GLOBAL];
    if (existing !== this.receiveSink) {
      if (typeof existing === 'function') {
        const existingOwned = existing as OwnedReceiveCallback;
        this.receiveSink[KEYLEAF_TAURI_PREV] = existingOwned[KEYLEAF_TAURI_OWNED]
          ? existingOwned[KEYLEAF_TAURI_PREV]
          : existing;
      } else {
        this.receiveSink[KEYLEAF_TAURI_PREV] = undefined;
      }
      rec[TAURI_HOST_LINK_RECEIVE_GLOBAL] = this.receiveSink;
    }
  }

  private uninstallReceiveSink(): void {
    if (!this.win) return;
    const rec = this.win as unknown as Record<string, unknown>;
    if (rec[TAURI_HOST_LINK_RECEIVE_GLOBAL] === this.receiveSink) {
      const prev = this.receiveSink[KEYLEAF_TAURI_PREV];
      if (prev !== undefined) {
        rec[TAURI_HOST_LINK_RECEIVE_GLOBAL] = prev;
      } else {
        delete rec[TAURI_HOST_LINK_RECEIVE_GLOBAL];
      }
    }
    this.receiveSink[KEYLEAF_TAURI_PREV] = undefined;
  }

  private attachEventListener(): void {
    if (this.eventAttached) return;
    const listen = this.resolveListen();
    if (!listen) return;

    this.eventAttached = true;
    const gen = this.lifecycleGeneration;
    const scopedHandler = (rawEvent: TauriEventPayload | unknown): void => {
      if (this.disposed || this.lifecycleGeneration !== gen) return;
      this.handleTauriEvent(rawEvent);
    };
    try {
      const maybeUnlisten = listen(this.eventName, scopedHandler);
      if (typeof maybeUnlisten === 'function') {
        if (this.disposed || this.lifecycleGeneration !== gen) {
          this.safeCallUnlisten(maybeUnlisten);
        } else {
          this.unlistenEvent = maybeUnlisten;
        }
        return;
      }
      Promise.resolve(maybeUnlisten)
        .then((unlisten) => {
          if (typeof unlisten !== 'function') return;
          if (this.disposed || this.lifecycleGeneration !== gen) {
            this.safeCallUnlisten(unlisten);
            return;
          }
          this.unlistenEvent = unlisten;
        })
        .catch(() => {
          if (this.lifecycleGeneration === gen) {
            this.eventAttached = false;
          }
        });
    } catch {
      this.eventAttached = false;
    }
  }

  private detachEventListener(): void {
    this.eventAttached = false;
    const unlisten = this.unlistenEvent;
    this.unlistenEvent = null;
    if (unlisten) {
      this.safeCallUnlisten(unlisten);
    }
  }

  private safeCallUnlisten(unlisten: TauriUnlistenFn): void {
    try {
      const res = unlisten();
      if (res && typeof (res as PromiseLike<void>).then === 'function') {
        void Promise.resolve(res).catch(() => {
          // Ignore asynchronous teardown errors from native event unregistration
        });
      }
    } catch {
      // Ignore synchronous teardown errors from native event unregistration
    }
  }

  private flushPendingOutbound(invoke: TauriInvokeFn): void {
    while (this.pendingOutbound.length > 0) {
      const next = this.pendingOutbound.shift();
      if (next !== undefined) {
        this.dispatchOutbound(invoke, next);
      }
    }
  }

  private dispatchOutbound(invoke: TauriInvokeFn, item: QueuedOutboundFrame): void {
    const gen = this.lifecycleGeneration;
    let invokeResult: Promise<unknown>;
    try {
      invokeResult = Promise.resolve(invoke(this.commandName, { frame: item.serialized }));
    } catch {
      invokeResult = Promise.reject(new Error('tauri_invoke_failed'));
    }

    invokeResult.then(
      (rawReply) => {
        if (this.disposed || this.lifecycleGeneration !== gen) return;
        if (rawReply === undefined || rawReply === null) return;
        const parsed = parseHostToWebFrame(rawReply);
        if (parsed && parsed.frame === 'intent_res' && parsed.intentId === item.intentId) {
          this.emit(parsed);
        }
      },
      () => {
        this.emitInternalError(item.intentId, gen);
      },
    );
  }

  private emitInternalError(intentId: string, gen: number): void {
    if (this.disposed || this.lifecycleGeneration !== gen) return;
    const reply: IntentReply = {
      frame: 'intent_res',
      intentId,
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        userMessage: GENERIC_DESKTOP_ERROR_MESSAGE,
      },
    };
    this.emit(reply);
  }

  private emit(frame: HostToWebFrame): void {
    if (this.disposed) return;
    for (const listener of Array.from(this.listeners)) {
      if (this.disposed) break;
      listener(frame);
    }
  }

  private readonly handleTauriEvent = (rawEvent: TauriEventPayload | unknown): void => {
    if (this.disposed) return;
    const payload = unwrapTauriEventPayload(rawEvent);
    const parsed = parseHostToWebFrame(payload);
    if (!parsed) return;
    this.emit(parsed);
  };
}
