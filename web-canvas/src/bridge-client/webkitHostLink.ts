import { BaseRpcHostLink, type RpcOutboundTransport } from './rpcHostLinkSupport';

export const WEBKIT_HOST_LINK_HANDLER_NAME = 'keyleafHostLink';
export const WEBKIT_HOST_LINK_RECEIVE_GLOBAL = '__keyleafWebKitHostLinkReceive';

const GENERIC_APP_ERROR_MESSAGE = 'The app could not complete that action. Please try again.';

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

export class WebKitHostLink extends BaseRpcHostLink {
  private readonly injectedHandler: WebKitScriptMessageHandler | undefined;
  private readonly handlerName: string;

  constructor(options: WebKitHostLinkOptions = {}) {
    super({
      targetWindow: options.targetWindow,
      autoSendReady: options.autoSendReady,
      initialAnchorBlockId: options.initialAnchorBlockId,
      receiveGlobalKey: WEBKIT_HOST_LINK_RECEIVE_GLOBAL,
      readyIdPrefix: 'webkit_ready',
      genericErrorMessage: GENERIC_APP_ERROR_MESSAGE,
    });
    this.injectedHandler = options.handler;
    this.handlerName = options.handlerName ?? WEBKIT_HOST_LINK_HANDLER_NAME;
  }

  protected override resolveTransport(): RpcOutboundTransport | null {
    const handler = this.injectedHandler ?? getWebKitMessageHandler(this.win, this.handlerName);
    if (!handler) return null;
    // Invoke postMessage as a method on handler to preserve native WebKit `this` binding.
    return (serialized: string) => handler.postMessage(serialized);
  }
}
