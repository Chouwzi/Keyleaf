import {
  createIntentRequest,
  parseHostToWebFrame,
  type HostLink,
  type HostToWebFrame,
  type IntentOp,
  type IntentReply,
  type IntentRequest,
} from './hostLink';

export const WEBKIT_HOST_LINK_HANDLER_NAME = 'keyleafHostLink';
export const WEBKIT_HOST_LINK_RECEIVE_GLOBAL = '__keyleafWebKitHostLinkReceive';

const MAX_PENDING_OUTBOUND = 256;
const GENERIC_APP_ERROR_MESSAGE = 'The app could not complete that action. Please try again.';

const KEYLEAF_WEBKIT_OWNED = Symbol('keyleafWebKitHostLinkReceiveOwned');
const KEYLEAF_WEBKIT_PREV = Symbol('keyleafWebKitHostLinkReceivePrev');

type OwnedReceiveCallback = ((raw: unknown) => void) & {
  [KEYLEAF_WEBKIT_OWNED]?: true;
  [KEYLEAF_WEBKIT_PREV]?: unknown;
};

interface QueuedOutboundFrame {
  intentId: string;
  op: IntentOp;
  serialized: string;
}

export interface WebKitScriptMessageHandler {
  postMessage(message: string): Promise<unknown> | unknown;
}

export interface WebKitHostLinkOptions {
  targetWindow?: Window;
  handler?: WebKitScriptMessageHandler;
  handlerName?: string;
  autoSendReady?: boolean;
  initialAnchorBlockId?: string | null;
}

export function getWebKitMessageHandler(
  targetWindow?: Window,
  handlerName: string = WEBKIT_HOST_LINK_HANDLER_NAME,
): WebKitScriptMessageHandler | null {
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return null;
  const webkit = (win as unknown as { webkit?: unknown }).webkit;
  if (typeof webkit !== 'object' || webkit === null) return null;
  const messageHandlers = (webkit as { messageHandlers?: unknown }).messageHandlers;
  if (typeof messageHandlers !== 'object' || messageHandlers === null) return null;
  const handler = (messageHandlers as Record<string, unknown>)[handlerName];
  if (
    typeof handler === 'object' &&
    handler !== null &&
    typeof (handler as { postMessage?: unknown }).postMessage === 'function'
  ) {
    return handler as WebKitScriptMessageHandler;
  }
  return null;
}

export function hasWebKitHostLink(targetWindow?: Window): boolean {
  return getWebKitMessageHandler(targetWindow) !== null;
}

export class WebKitHostLink implements HostLink {
  private readonly win: Window | undefined;
  private readonly injectedHandler: WebKitScriptMessageHandler | undefined;
  private readonly handlerName: string;
  private readonly autoSendReady: boolean;
  private readonly initialAnchorBlockId: string | null;
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly pendingOutbound: QueuedOutboundFrame[] = [];
  private readonly receiveSink: OwnedReceiveCallback;
  private started = false;
  private disposed = false;
  private lifecycleGeneration = 0;
  private readySeq = 0;

  constructor(options: WebKitHostLinkOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.injectedHandler = options.handler;
    this.handlerName = options.handlerName ?? WEBKIT_HOST_LINK_HANDLER_NAME;
    this.autoSendReady = options.autoSendReady ?? true;
    this.initialAnchorBlockId = options.initialAnchorBlockId ?? null;

    const sink: OwnedReceiveCallback = (raw: unknown): void => {
      if (this.disposed) return;
      const parsed = parseHostToWebFrame(raw);
      if (!parsed) return;
      this.emit(parsed);
    };
    sink[KEYLEAF_WEBKIT_OWNED] = true;
    this.receiveSink = sink;
  }

  start(): void {
    if (this.started && !this.disposed) return;
    this.disposed = false;
    this.started = true;
    this.lifecycleGeneration += 1;

    this.installReceiveSink();

    const handler = this.resolveHandler();
    if (handler) {
      const flushedReady = this.pendingOutbound.some((item) => item.op === 'notebook.ready');
      this.flushPendingOutbound(handler);
      if (this.autoSendReady && !flushedReady) {
        const readyFrame = createIntentRequest(
          'notebook.ready',
          { anchorBlockId: this.initialAnchorBlockId },
          `webkit_ready_${++this.readySeq}`,
        );
        this.dispatchOutbound(handler, {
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
    const handler = this.started ? this.resolveHandler() : null;
    if (handler && this.started) {
      this.flushPendingOutbound(handler);
      this.dispatchOutbound(handler, item);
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
    this.pendingOutbound.length = 0;
    this.listeners.clear();
  }

  private resolveHandler(): WebKitScriptMessageHandler | null {
    if (this.injectedHandler) return this.injectedHandler;
    return getWebKitMessageHandler(this.win, this.handlerName);
  }

  private installReceiveSink(): void {
    if (!this.win) return;
    const rec = this.win as unknown as Record<string, unknown>;
    const existing = rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL];
    if (existing !== this.receiveSink) {
      if (typeof existing === 'function') {
        const existingOwned = existing as OwnedReceiveCallback;
        this.receiveSink[KEYLEAF_WEBKIT_PREV] = existingOwned[KEYLEAF_WEBKIT_OWNED]
          ? existingOwned[KEYLEAF_WEBKIT_PREV]
          : existing;
      } else {
        this.receiveSink[KEYLEAF_WEBKIT_PREV] = undefined;
      }
      rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL] = this.receiveSink;
    }
  }

  private uninstallReceiveSink(): void {
    if (!this.win) return;
    const rec = this.win as unknown as Record<string, unknown>;
    if (rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL] === this.receiveSink) {
      const prev = this.receiveSink[KEYLEAF_WEBKIT_PREV];
      if (prev !== undefined) {
        rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL] = prev;
      } else {
        delete rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL];
      }
    }
    this.receiveSink[KEYLEAF_WEBKIT_PREV] = undefined;
  }

  private flushPendingOutbound(handler: WebKitScriptMessageHandler): void {
    while (this.pendingOutbound.length > 0) {
      const next = this.pendingOutbound.shift();
      if (next !== undefined) {
        this.dispatchOutbound(handler, next);
      }
    }
  }

  private dispatchOutbound(handler: WebKitScriptMessageHandler, item: QueuedOutboundFrame): void {
    const gen = this.lifecycleGeneration;
    let replyPromise: Promise<unknown>;
    try {
      replyPromise = Promise.resolve(handler.postMessage(item.serialized));
    } catch {
      replyPromise = Promise.reject(new Error('webkit_post_message_failed'));
    }

    replyPromise.then(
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
        userMessage: GENERIC_APP_ERROR_MESSAGE,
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
}
