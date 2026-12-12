export type MeetingWorkspaceMessage = Pick<MessageEvent, 'data' | 'origin' | 'source'>;

interface MeetingSubscriber {
  origins: ReadonlySet<string>;
  receive: (message: MeetingWorkspaceMessage) => void;
  acceptsConnection: boolean;
}

interface MeetingWorkspaceRelay {
  subscribers: Set<MeetingSubscriber>;
  latestStatus?: MeetingWorkspaceMessage;
  close: () => void;
}

const relays = new WeakMap<Window, MeetingWorkspaceRelay>();

function createRelay(win: Window): MeetingWorkspaceRelay {
  const subscribers = new Set<MeetingSubscriber>();
  let currentPort: MessagePort | undefined;
  const acceptsOrigin = (origin: string) =>
    Array.from(subscribers).some((subscriber) => subscriber.acceptsConnection && subscriber.origins.has(origin));

  const connect = (event: MessageEvent) => {
    if (event.source !== win.parent || !acceptsOrigin(event.origin) ||
        event.data?.type !== 'KEYLEAF_WORKSPACE_CONNECT' || event.ports.length !== 1) return;

    const address = new URL(win.location.href);
    address.hash = '';
    const [port] = event.ports;
    // Older panels include an expected URL. Current panels check the URL reported by this frame.
    if (!port || (event.data.url !== undefined && address.href !== event.data.url)) {
      port?.close();
      return;
    }

    currentPort?.close();
    relay.latestStatus = undefined;
    currentPort = port;
    const { origin, source } = event;
    port.onmessage = ({ data }) => {
      if (currentPort !== port || !acceptsOrigin(origin) ||
          data?.source !== 'keyleaf-meet-extension' ||
          (data.type !== 'MEET_CALL_STATUS' && data.type !== 'MEET_CAPTION_LINE')) return;
      const message = { data, origin, source };
      if (data.type === 'MEET_CALL_STATUS') relay.latestStatus = message;
      for (const subscriber of subscribers) {
        if (subscriber.origins.has(origin)) subscriber.receive(message);
      }
    };
    port.postMessage({ type: 'WORKSPACE_READY', url: address.href });
  };
  const relay: MeetingWorkspaceRelay = {
    subscribers,
    close: () => {
      win.removeEventListener('message', connect);
      currentPort?.close();
    },
  };
  win.addEventListener('message', connect);
  return relay;
}

export function subscribeToMeetingWorkspace(
  win: Window,
  origins: ReadonlySet<string>,
  receive: MeetingSubscriber['receive'],
  acceptsConnection = false,
): () => void {
  if (!win.parent || win.parent === win) return () => {};
  const relay = relays.get(win) ?? createRelay(win);
  relays.set(win, relay);
  const subscriber = { origins, receive, acceptsConnection };
  relay.subscribers.add(subscriber);
  const status = relay.latestStatus;
  if (status && origins.has(status.origin)) receive(status);
  return () => {
    relay.subscribers.delete(subscriber);
    if (!relay.subscribers.size) {
      relay.close();
      relays.delete(win);
    }
  };
}
