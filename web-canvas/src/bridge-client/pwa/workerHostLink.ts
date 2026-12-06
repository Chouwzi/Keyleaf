import {
  parseHostToWebFrame,
  type HostToWebFrame,
  type IntentReply,
} from '../hostLink';
import { BaseRpcHostLink, type RpcOutboundTransport } from '../rpcHostLinkSupport';

export const WORKER_HOST_LINK_RECEIVE_GLOBAL = '__keyleafWorkerHostLinkReceive';
export const WORKER_HOST_PORT_GLOBAL = '__keyleafWorkerHostPort';

const GENERIC_WORKER_ERROR_MESSAGE = 'The app could not complete that action. Please try again.';
const MAX_TRACKED_PENDING_INTENTS = 1_024;

const FORBIDDEN_SECRET_KEYS: ReadonlySet<string> = new Set([
  'apikey',
  'xapikey',
  'cfaccessclientsecret',
  'accesstoken',
  'refreshtoken',
  'bearertoken',
  'idtoken',
  'sessiontoken',
  'authorization',
  'password',
  'clientsecret',
  'privatekey',
  'secretkey',
]);

export interface WorkerMessagePortLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message' | 'messageerror', listener: (event: MessageEvent) => void): void;
  removeEventListener(
    type: 'message' | 'messageerror',
    listener: (event: MessageEvent) => void,
  ): void;
  start?(): void;
  close?(): void;
}

export interface WorkerHostLinkOptions {
  targetWindow?: Window;
  port?: WorkerMessagePortLike;
  portFactory?: () => WorkerMessagePortLike | null;
  /** Whether dispose() should call port.close(). Defaults to true only when created by portFactory. */
  closePortOnDispose?: boolean;
  autoSendReady?: boolean;
  initialAnchorBlockId?: string | null;
  /** Require inbound intent_res.intentId to match an in-flight outbound IntentRequest (default true). */
  strictReplyCorrelation?: boolean;
}

function isWorkerMessagePortLike(candidate: unknown): candidate is WorkerMessagePortLike {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof (candidate as WorkerMessagePortLike).postMessage === 'function' &&
    typeof (candidate as WorkerMessagePortLike).addEventListener === 'function' &&
    typeof (candidate as WorkerMessagePortLike).removeEventListener === 'function'
  );
}

export function getWorkerHostPort(targetWindow?: Window): WorkerMessagePortLike | null {
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return null;
  const candidate = (win as unknown as Record<string, unknown>)[WORKER_HOST_PORT_GLOBAL];
  return isWorkerMessagePortLike(candidate) ? candidate : null;
}

export function hasWorkerHostLink(targetWindow?: Window): boolean {
  return getWorkerHostPort(targetWindow) !== null;
}

function containsForbiddenSecretKey(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): boolean {
  if (value === null || value === undefined || typeof value !== 'object') {
    return false;
  }
  if (depth > 12) {
    return true;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsForbiddenSecretKey(item, seen, depth + 1)) return true;
    }
    return false;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const canonicalKey = key.toLowerCase().replace(/[-_]/g, '');
    if (FORBIDDEN_SECRET_KEYS.has(canonicalKey)) {
      return true;
    }
    if (containsForbiddenSecretKey(nested, seen, depth + 1)) {
      return true;
    }
  }
  return false;
}

function extractIntentIdFromSerialized(serialized: string): string | null {
  try {
    const parsed = JSON.parse(serialized) as { frame?: unknown; intentId?: unknown };
    if (
      parsed &&
      parsed.frame === 'intent_req' &&
      typeof parsed.intentId === 'string' &&
      parsed.intentId.length > 0
    ) {
      return parsed.intentId;
    }
  } catch {
    // Ignore malformed outbound strings
  }
  return null;
}

/**
 * Dedicated Web Worker `MessagePort` adapter for Keyleaf's 4-frame `HostLink` wire seam.
 * Extends `BaseRpcHostLink` for bounded 256-frame outbound queuing, `notebook.ready` deduplication,
 * strict `parseHostToWebFrame` validation, `intentId` reply correlation, ownership-safe `dispose()`,
 * and fail-closed zero-secret inbound filtering.
 */
export class WorkerHostLink extends BaseRpcHostLink {
  private readonly injectedPort: WorkerMessagePortLike | undefined;
  private readonly portFactory: (() => WorkerMessagePortLike | null) | undefined;
  private readonly closePortOnDispose: boolean;
  private readonly strictReplyCorrelation: boolean;

  private activePort: WorkerMessagePortLike | null = null;
  private attachedMessageHandler: ((event: MessageEvent) => void) | null = null;
  private attachedErrorHandler: ((event: MessageEvent) => void) | null = null;
  private readonly pendingIntentIds = new Set<string>();

  constructor(options: WorkerHostLinkOptions = {}) {
    super({
      targetWindow: options.targetWindow,
      autoSendReady: options.autoSendReady,
      initialAnchorBlockId: options.initialAnchorBlockId,
      receiveGlobalKey: WORKER_HOST_LINK_RECEIVE_GLOBAL,
      readyIdPrefix: 'worker_ready',
      genericErrorMessage: GENERIC_WORKER_ERROR_MESSAGE,
    });
    this.injectedPort = options.port;
    this.portFactory = options.portFactory;
    this.closePortOnDispose = options.closePortOnDispose ?? Boolean(options.portFactory);
    this.strictReplyCorrelation = options.strictReplyCorrelation ?? true;
  }

  protected override resolveTransport(): RpcOutboundTransport | null {
    const port = this.resolvePort();
    if (!port) return null;
    this.ensurePortAttached(port);

    return (serialized: string) => {
      const intentId = extractIntentIdFromSerialized(serialized);
      if (intentId) {
        this.trackPendingIntent(intentId);
      }
      try {
        port.postMessage(serialized);
      } catch (err) {
        if (intentId) {
          this.pendingIntentIds.delete(intentId);
        }
        throw err;
      }
      return undefined;
    };
  }

  protected override onStart(): void {
    const port = this.resolvePort();
    if (port) {
      this.ensurePortAttached(port);
    }
  }

  protected override onBeforeSendWithTransport(): void {
    const port = this.resolvePort();
    if (port) {
      this.ensurePortAttached(port);
    }
  }

  protected override onDispose(): void {
    this.detachPort();
    this.pendingIntentIds.clear();
  }

  protected override emitRawFrame(raw: unknown): void {
    if (this.disposed) return;
    const parsed = parseHostToWebFrame(raw);
    if (!parsed) return;
    this.dispatchValidatedInboundFrame(parsed);
  }

  private resolvePort(): WorkerMessagePortLike | null {
    if (this.activePort) return this.activePort;
    if (this.injectedPort) return this.injectedPort;
    if (this.portFactory) {
      try {
        const created = this.portFactory();
        if (created) {
          this.activePort = created;
          return created;
        }
      } catch {
        return null;
      }
    }
    return getWorkerHostPort(this.win);
  }

  private ensurePortAttached(port: WorkerMessagePortLike): void {
    if (this.activePort === port && this.attachedMessageHandler !== null) {
      return;
    }
    if (this.activePort && this.activePort !== port) {
      this.detachPort();
    }
    this.activePort = port;
    const gen = this.lifecycleGeneration;

    const messageHandler = (event: MessageEvent): void => {
      if (this.disposed || this.lifecycleGeneration !== gen) return;
      this.emitRawFrame(event.data);
    };
    const errorHandler = (): void => {
      // Drop uncloneable worker messageerror payloads safely without throwing into the UI tree.
    };

    this.attachedMessageHandler = messageHandler;
    this.attachedErrorHandler = errorHandler;
    port.addEventListener('message', messageHandler);
    port.addEventListener('messageerror', errorHandler);
    port.start?.();
  }

  private detachPort(): void {
    const port = this.activePort;
    const msgHandler = this.attachedMessageHandler;
    const errHandler = this.attachedErrorHandler;
    this.activePort = null;
    this.attachedMessageHandler = null;
    this.attachedErrorHandler = null;

    if (!port) return;
    if (msgHandler) {
      port.removeEventListener('message', msgHandler);
    }
    if (errHandler) {
      port.removeEventListener('messageerror', errHandler);
    }
    if (this.closePortOnDispose) {
      try {
        port.close?.();
      } catch {
        // Ignore teardown errors when closing a worker port
      }
    }
  }

  private trackPendingIntent(intentId: string): void {
    if (this.pendingIntentIds.size >= MAX_TRACKED_PENDING_INTENTS) {
      const oldest = this.pendingIntentIds.values().next().value;
      if (oldest !== undefined) {
        this.pendingIntentIds.delete(oldest);
      }
    }
    this.pendingIntentIds.add(intentId);
  }

  private dispatchValidatedInboundFrame(frame: HostToWebFrame): void {
    if (frame.frame === 'intent_res') {
      if (this.strictReplyCorrelation) {
        if (!this.pendingIntentIds.has(frame.intentId)) {
          return;
        }
        this.pendingIntentIds.delete(frame.intentId);
      }
      if (frame.ok && containsForbiddenSecretKey(frame.data)) {
        const sanitizedError: IntentReply = {
          frame: 'intent_res',
          intentId: frame.intentId,
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            userMessage: GENERIC_WORKER_ERROR_MESSAGE,
          },
        };
        this.emit(sanitizedError);
        return;
      }
      this.emit(frame);
      return;
    }

    this.emit(frame);
  }
}
