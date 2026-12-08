import type { IncomingMessage } from 'node:http';
import { isIPv4 } from 'node:net';
import { TLSSocket } from 'node:tls';

export const AI_PROXY_PATH = '/__ai_proxy';
export const PROXY_HOP_HEADER = 'x-keyleaf-proxy-hop';

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

export function isLocalAiRequest(req: IncomingMessage): boolean {
  const { host = '', origin, 'sec-fetch-site': site } = req.headers;
  if (req.headers[PROXY_HOP_HEADER] !== undefined || !LOOPBACK_HOST.test(host)) return false;

  const address = req.socket.remoteAddress ?? '';
  const ipv4 = address.replace(/^::ffff:/i, '');
  if (address !== '::1' && !(isIPv4(ipv4) && ipv4.startsWith('127.'))) return false;
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  if (origin === undefined) return true;

  try {
    const protocol = req.socket instanceof TLSSocket ? 'https:' : 'http:';
    return origin === new URL(`${protocol}//${host}`).origin;
  } catch {
    return false;
  }
}
