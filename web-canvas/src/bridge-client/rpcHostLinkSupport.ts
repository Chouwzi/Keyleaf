import {
  createIntentRequest,
  parseHostToWebFrame,
  type HostLink,
  type HostToWebFrame,
  type IntentOp,
  type IntentReply,
  type IntentRequest,
} from './hostLink';

const MAX_PENDING_OUTBOUND = 256;

const KEYLEAF_RECEIVE_OWNED = Symbol('keyleafHostLinkReceiveOwned');
const KEYLEAF_RECEIVE_PREV = Symbol('keyleafHostLinkReceivePrev');

type OwnedReceiveCallback = ((raw: unknown) => void) & {
  [KEYLEAF_RECEIVE_OWNED]?: true;
  [KEYLEAF_RECEIVE_PREV]?: unknown;
};

export interface QueuedOutboundFrame {
  intentId: string;
  op: IntentOp;
  serialized: string;
}

export type RpcOutboundTransport = (serialized: string) => unknown;

export interface BaseRpcHostLinkConfig {
  targetWindow?: Window;
  autoSendReady?: boolean;
  initialAnchorBlockId?: string | null;
  receiveGlobalKey: string;
  readyIdPrefix: string;
  genericErrorMessage: string;
}

export abstract class BaseRpcHostLink implements HostLink {
  protected readonly win: Window | undefined;
  private readonly autoSendReady: boolean;
  private readonly initialAnchorBlockId: string | null;
  private readonly receiveGlobalKey: string;
  private readonly readyIdPrefix: string;
  private readonly genericErrorMessage: string;
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly pendingOutbound: QueuedOutboundFrame[] = [];
  private readonly receiveSink: OwnedReceiveCallback;
  protected started = false;
  protected disposed = false;
  protected lifecycleGeneration = 0;
  private readySeq = 0;

  protected constructor(config: BaseRpcHostLinkConfig) {
    this.win = config.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.autoSendReady = config.autoSendReady ?? true;
    this.initialAnchorBlockId = config.initialAnchorBlockId ?? null;
    this.receiveGlobalKey = config.receiveGlobalKey;
    this.readyIdPrefix = config.readyIdPrefix;
    this.genericErrorMessage = config.genericErrorMessage;

    const sink: OwnedReceiveCallback = (raw: unknown): void => {
      this.emitRawFrame(raw);
    };
    sink[KEYLEAF_RECEIVE_OWNED] = true;
    this.receiveSink = sink;
  }

  protected abstract resolveTransport(): RpcOutboundTransport | null;

  protected onStart(): void {
    // Subclasses may attach native event streams.
  }

  protected onBeforeSendWithTransport(): void {
    // Subclasses may lazily attach native event streams on late bridge injection.
  }

  protected onDispose(): void {
    // Subclasses may detach native event streams.
  }

  start(): void {
    if (this.started && !this.disposed) return;
    this.disposed = false;
    this.started = true;
    this.lifecycleGeneration += 1;

    this.installReceiveSink();
    this.onStart();

    const transport = this.resolveTransport();
    if (transport) {
      const flushedReady = this.pendingOutbound.some((item) => item.op === 'notebook.ready');
      this.flushPendingOutbound(transport);
      if (this.autoSendReady && !flushedReady) {
        const readyFrame = createIntentRequest(
          'notebook.ready',
          { anchorBlockId: this.initialAnchorBlockId },
          `${this.readyIdPrefix}_${++this.readySeq}`,
        );
        void this.dispatchOutbound(
          transport,
          {
            intentId: readyFrame.intentId,
            op: readyFrame.op,
            serialized: JSON.stringify(readyFrame),
          },
          this.lifecycleGeneration,
        );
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
    const transport = this.started ? this.resolveTransport() : null;
    if (transport && this.started) {
      this.onBeforeSendWithTransport();
      this.flushPendingOutbound(transport);
      void this.dispatchOutbound(transport, item, this.lifecycleGeneration);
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
    this.onDispose();
    this.pendingOutbound.length = 0;
    this.listeners.clear();
  }

  protected emitRawFrame(raw: unknown): void {
    if (this.disposed) return;
    const parsed = parseHostToWebFrame(raw);
    if (!parsed) return;
    this.emit(parsed);
  }

  protected emit(frame: HostToWebFrame): void {
    if (this.disposed) return;
    for (const listener of Array.from(this.listeners)) {
      if (this.disposed) break;
      listener(frame);
    }
  }

  private installReceiveSink(): void {
    if (!this.win) return;
    const rec = this.win as unknown as Record<string, unknown>;
    const existing = rec[this.receiveGlobalKey];
    if (existing !== this.receiveSink) {
      if (typeof existing === 'function') {
        const existingOwned = existing as OwnedReceiveCallback;
        this.receiveSink[KEYLEAF_RECEIVE_PREV] = existingOwned[KEYLEAF_RECEIVE_OWNED]
          ? existingOwned[KEYLEAF_RECEIVE_PREV]
          : existing;
      } else {
        this.receiveSink[KEYLEAF_RECEIVE_PREV] = undefined;
      }
      rec[this.receiveGlobalKey] = this.receiveSink;
    }
  }

  private uninstallReceiveSink(): void {
    if (!this.win) return;
    const rec = this.win as unknown as Record<string, unknown>;
    if (rec[this.receiveGlobalKey] === this.receiveSink) {
      const prev = this.receiveSink[KEYLEAF_RECEIVE_PREV];
      if (prev !== undefined) {
        rec[this.receiveGlobalKey] = prev;
      } else {
        delete rec[this.receiveGlobalKey];
      }
    }
    this.receiveSink[KEYLEAF_RECEIVE_PREV] = undefined;
  }

  private flushPendingOutbound(transport: RpcOutboundTransport): void {
    while (this.pendingOutbound.length > 0) {
      const next = this.pendingOutbound.shift();
      if (next !== undefined) {
        void this.dispatchOutbound(transport, next, this.lifecycleGeneration);
      }
    }
  }

  private async dispatchOutbound(
    transport: RpcOutboundTransport,
    item: QueuedOutboundFrame,
    gen: number,
  ): Promise<void> {
    let awaited = false;
    try {
      const pending = transport(item.serialized);
      awaited = true;
      const rawReply = await pending;
      if (this.disposed || this.lifecycleGeneration !== gen) return;
      if (rawReply === undefined || rawReply === null) return;
      const parsed = parseHostToWebFrame(rawReply);
      if (parsed && parsed.frame === 'intent_res' && parsed.intentId === item.intentId) {
        this.emit(parsed);
      }
    } catch {
      if (!awaited) {
        await Promise.resolve();
      }
      this.emitInternalError(item.intentId, gen);
    }
  }

  private emitInternalError(intentId: string, gen: number): void {
    if (this.disposed || this.lifecycleGeneration !== gen) return;
    const reply: IntentReply = {
      frame: 'intent_res',
      intentId,
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        userMessage: this.genericErrorMessage,
      },
    };
    this.emit(reply);
  }
}
