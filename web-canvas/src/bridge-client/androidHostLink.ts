import {
  createIntentRequest,
  parseHostToWebFrame,
  type HostLink,
  type HostToWebFrame,
  type IntentRequest,
} from './hostLink';

export const ANDROID_HOST_LINK_GLOBAL = '__keyleafHostLink';
const MAX_PENDING_OUTBOUND = 256;

export interface AndroidWebMessageObject {
  postMessage(message: string): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export interface AndroidHostLinkOptions {
  targetWindow?: Window;
  autoSendReady?: boolean;
  initialAnchorBlockId?: string | null;
}

export function getAndroidWebMessageObject(targetWindow?: Window): AndroidWebMessageObject | null {
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return null;
  const candidate = (win as unknown as Record<string, unknown>)[ANDROID_HOST_LINK_GLOBAL];
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof (candidate as AndroidWebMessageObject).postMessage === 'function' &&
    typeof (candidate as AndroidWebMessageObject).addEventListener === 'function' &&
    typeof (candidate as AndroidWebMessageObject).removeEventListener === 'function'
  ) {
    return candidate as AndroidWebMessageObject;
  }
  return null;
}

export function hasAndroidHostLink(targetWindow?: Window): boolean {
  return getAndroidWebMessageObject(targetWindow) !== null;
}

export class AndroidHostLink implements HostLink {
  private readonly win: Window | undefined;
  private readonly autoSendReady: boolean;
  private readonly initialAnchorBlockId: string | null;
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly pendingOutbound: string[] = [];
  private attachedTarget: AndroidWebMessageObject | null = null;
  private started = false;
  private disposed = false;
  private readySeq = 0;

  constructor(options: AndroidHostLinkOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.autoSendReady = options.autoSendReady ?? true;
    this.initialAnchorBlockId = options.initialAnchorBlockId ?? null;
  }

  start(): void {
    if (this.started && !this.disposed) return;
    this.disposed = false;
    this.started = true;
    const hostObject = getAndroidWebMessageObject(this.win);
    if (hostObject) {
      if (this.attachedTarget && this.attachedTarget !== hostObject) {
        this.attachedTarget.removeEventListener('message', this.handleHostMessage);
      }
      this.attachedTarget = hostObject;
      hostObject.addEventListener('message', this.handleHostMessage);
      const flushedReady = this.pendingOutbound.some((raw) => this.isNotebookReadyPayload(raw));
      this.flushPendingOutbound(hostObject);
      if (this.autoSendReady && !flushedReady) {
        const readyFrame = createIntentRequest(
          'notebook.ready',
          { anchorBlockId: this.initialAnchorBlockId },
          `android_ready_${++this.readySeq}`,
        );
        hostObject.postMessage(JSON.stringify(readyFrame));
      }
    }
  }

  send(frame: IntentRequest): void {
    if (this.disposed) return;
    const serialized = JSON.stringify(frame);
    const hostObject = this.attachedTarget ?? getAndroidWebMessageObject(this.win);
    if (hostObject && this.started) {
      if (this.attachedTarget !== hostObject) {
        this.attachedTarget = hostObject;
        hostObject.addEventListener('message', this.handleHostMessage);
      }
      this.flushPendingOutbound(hostObject);
      hostObject.postMessage(serialized);
      return;
    }
    if (this.pendingOutbound.length >= MAX_PENDING_OUTBOUND) {
      this.pendingOutbound.shift();
    }
    this.pendingOutbound.push(serialized);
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
    if (this.attachedTarget) {
      this.attachedTarget.removeEventListener('message', this.handleHostMessage);
      this.attachedTarget = null;
    }
    this.pendingOutbound.length = 0;
    this.listeners.clear();
  }

  private isNotebookReadyPayload(raw: string): boolean {
    try {
      const parsed = JSON.parse(raw) as { frame?: unknown; op?: unknown };
      return parsed.frame === 'intent_req' && parsed.op === 'notebook.ready';
    } catch {
      return false;
    }
  }

  private flushPendingOutbound(hostObject: AndroidWebMessageObject): void {
    while (this.pendingOutbound.length > 0) {
      const next = this.pendingOutbound.shift();
      if (next !== undefined) {
        hostObject.postMessage(next);
      }
    }
  }

  private readonly handleHostMessage = (event: MessageEvent): void => {
    if (this.disposed) return;
    const parsed = parseHostToWebFrame(event.data);
    if (!parsed) return;
    for (const listener of this.listeners) {
      listener(parsed);
    }
  };
}
