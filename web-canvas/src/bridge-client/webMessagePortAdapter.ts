import type { TransportPort } from './transport';
import {
  parseKotlinMessage,
  type KotlinToWebMessage,
  type WebToKotlinMessage,
} from './types';

export interface WebMessagePortAdapterOptions {
  targetWindow?: Window;
}

interface NativePostBridge {
  postMessage(message: string): void;
}

export class WebMessagePortAdapter implements TransportPort {
  private readonly win: Window;
  private readonly listeners = new Set<(message: KotlinToWebMessage) => void>();
  private readonly pendingOutbound: string[] = [];
  private port: MessagePort | null = null;
  private disposed = false;

  constructor(options: WebMessagePortAdapterOptions = {}) {
    this.win = options.targetWindow ?? window;
    this.win.addEventListener('message', this.handleWindowMessage);
  }

  send(message: WebToKotlinMessage): void {
    if (this.disposed) return;
    const serialized = JSON.stringify(message);
    if (this.port) {
      this.port.postMessage(serialized);
      return;
    }
    const nativeBridge = this.getNativeBridge();
    if (nativeBridge) {
      nativeBridge.postMessage(serialized);
      return;
    }
    this.pendingOutbound.push(serialized);
  }

  subscribe(listener: (message: KotlinToWebMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (!this.disposed) return;
    this.disposed = false;
    this.win.addEventListener('message', this.handleWindowMessage);
    if (this.port) {
      this.port.onmessage = (portEvent: MessageEvent) => {
        this.dispatchRaw(portEvent.data);
      };
      this.port.start?.();
      this.flushPendingOutbound();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.win.removeEventListener('message', this.handleWindowMessage);
    if (this.port) {
      this.port.onmessage = null;
    }
    this.pendingOutbound.length = 0;
    this.listeners.clear();
  }

  private getNativeBridge(): NativePostBridge | null {
    const candidate = (this.win as unknown as { __voiceNoteNative?: unknown }).__voiceNoteNative;
    if (
      typeof candidate === 'object' &&
      candidate !== null &&
      typeof (candidate as NativePostBridge).postMessage === 'function'
    ) {
      return candidate as NativePostBridge;
    }
    return null;
  }

  private readonly handleWindowMessage = (event: MessageEvent): void => {
    if (this.disposed) return;
    const transferredPort = event.ports?.[0];
    if (transferredPort) {
      if (this.port) {
        this.port.onmessage = null;
        this.port.close();
      }
      this.port = transferredPort;
      this.port.onmessage = (portEvent: MessageEvent) => {
        this.dispatchRaw(portEvent.data);
      };
      this.port.start?.();
      this.flushPendingOutbound();
      return;
    }
    this.dispatchRaw(event.data);
  };

  private flushPendingOutbound(): void {
    if (!this.port) return;
    while (this.pendingOutbound.length > 0) {
      const next = this.pendingOutbound.shift();
      if (next !== undefined) {
        this.port.postMessage(next);
      }
    }
  }

  private dispatchRaw(raw: unknown): void {
    const parsed = parseKotlinMessage(raw);
    if (!parsed) return;
    for (const listener of this.listeners) {
      listener(parsed);
    }
  }
}
