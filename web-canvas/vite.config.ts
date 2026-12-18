import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { createFileSummaryMiddleware } from './server/fileSummary.ts';
import { AI_PROXY_PATH, isLocalAiRequest, PROXY_HOP_HEADER } from './server/localAiRequest.ts';
import { FILE_SUMMARY_PATH } from './src/shared/fileSummary.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidWebAssetsDir = path.resolve(
  __dirname,
  '../android-app/app/src/main/assets/web',
);
const distDir = path.resolve(__dirname, 'dist');

function mirrorDistBundle(): Plugin {
  return {
    name: 'mirror-dist-bundle',
    closeBundle() {
      if (!fs.existsSync(androidWebAssetsDir)) {
        return;
      }
      fs.rmSync(distDir, { recursive: true, force: true });
      fs.cpSync(androidWebAssetsDir, distDir, { recursive: true });
    },
  };
}

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  '192.0.0.192',
  'fd00:ec2::254',
]);

const BLOCKED_METADATA_SUFFIXES = [
  '.metadata.google.internal',
  '.metadata.goog',
  '.ec2.internal',
  '.metadata.internal',
];

function parseIpv4TailToGroups(ipv4: string): [number, number] | null {
  const parts = ipv4.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [((octets[0]! << 8) | octets[1]!) >>> 0, ((octets[2]! << 8) | octets[3]!) >>> 0];
}

function expandIpv6Groups(rawHost: string): number[] | null {
  if (!rawHost.includes(':')) return null;
  const doubleColonParts = rawHost.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const ipv4Groups = parseIpv4TailToGroups(token);
        if (!ipv4Groups) return null;
        out.push(ipv4Groups[0], ipv4Groups[1]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  const left = parseSegmentList(doubleColonParts[0] ?? '');
  if (!left) return null;
  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSegmentList(doubleColonParts[1] ?? '');
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function extractEmbeddedIpv4FromIpv6(groups: readonly number[]): string | null {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return groupsToIpv4(g6, g7);
  }
  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return groupsToIpv4(g6, g7);
  }
  // IPv4-compatible ::/96 (excluding ::1 loopback and :: unspecified)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    (g6 !== 0 || g7 > 1)
  ) {
    return groupsToIpv4(g6, g7);
  }
  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return groupsToIpv4(g6, g7);
  }
  // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return groupsToIpv4(g6, g7);
  }
  // 6to4 prefix 2002::/16 (embeds IPv4 in groups 1..2)
  if (g0 === 0x2002) {
    return groupsToIpv4(g1, g2);
  }
  return null;
}

function isBlockedIpv4Host(ipv4: string): boolean {
  if (BLOCKED_METADATA_HOSTS.has(ipv4)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true;
  if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true;
  return false;
}

function stripBracketsAndTrailingDots(rawHostname: string): string {
  let host = rawHostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 0x2e) {
    end -= 1;
  }
  return end === host.length ? host : host.slice(0, end);
}

function isLoopbackProxyHost(rawHostname: string): boolean {
  const host = stripBracketsAndTrailingDots(rawHostname);
  if (!host) return false;
  if (host === 'localhost') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    return parseIpv4TailToGroups(host) !== null;
  }
  const ipv6Groups = expandIpv6Groups(host);
  return Boolean(
    ipv6Groups &&
      ipv6Groups[0] === 0 &&
      ipv6Groups[1] === 0 &&
      ipv6Groups[2] === 0 &&
      ipv6Groups[3] === 0 &&
      ipv6Groups[4] === 0 &&
      ipv6Groups[5] === 0 &&
      ipv6Groups[6] === 0 &&
      ipv6Groups[7] === 1,
  );
}

function isBlockedMetadataOrLinkLocalHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (BLOCKED_METADATA_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return isBlockedIpv4Host(host);
  }
  const ipv6Groups = expandIpv6Groups(host);
  if (ipv6Groups) {
    const allZero = ipv6Groups.every((g) => g === 0);
    if (allZero) return true;
    const g0 = ipv6Groups[0]!;
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
    // AWS IPv6 IMDS fd00:ec2::254
    if (
      g0 === 0xfd00 &&
      ipv6Groups[1] === 0x0ec2 &&
      ipv6Groups[2] === 0 &&
      ipv6Groups[3] === 0 &&
      ipv6Groups[4] === 0 &&
      ipv6Groups[5] === 0 &&
      ipv6Groups[6] === 0 &&
      ipv6Groups[7] === 0x0254
    ) {
      return true;
    }
    const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(ipv6Groups);
    if (embeddedIpv4 && isBlockedIpv4Host(embeddedIpv4)) {
      return true;
    }
  }
  return false;
}

export type ProxyUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; status: 400 | 403; error: string };

export function validateAiProxyTargetUrl(rawUrl: unknown): ProxyUrlValidationResult {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  let parsed: URL;
  let pathname: string;
  try {
    parsed = new URL(rawUrl);
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  if (pathname === AI_PROXY_PATH || pathname === FILE_SUMMARY_PATH) {
    return { ok: false, status: 403, error: 'Target path is not allowed' };
  }
  if (isBlockedMetadataOrLinkLocalHost(parsed.hostname)) {
    return { ok: false, status: 403, error: 'Target host is not allowed' };
  }
  return { ok: true, url: parsed.toString() };
}

export interface AiProxyTimeouts {
  bodyReadTimeoutMs?: number;
  headersTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  totalTimeoutMs?: number;
}

const DEFAULT_AI_PROXY_TIMEOUTS = {
  bodyReadTimeoutMs: 30_000,
  headersTimeoutMs: 65_000,
  streamIdleTimeoutMs: 45_000,
  totalTimeoutMs: 180_000,
} as const;

const MAX_AI_PROXY_REQUEST_BYTES = 25 * 1024 * 1024;
const MAX_AI_PROXY_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_RETRY_AFTER_HEADER_LENGTH = 64;
const PRINTABLE_ASCII_HEADER_RE = /^[\x20-\x7e]{1,64}$/;

const ALLOWED_PROXY_OUTBOUND_HEADERS = new Set([
  'content-type',
  'accept',
  'authorization',
  'x-goog-api-key',
  'cf-access-client-id',
  'cf-access-client-secret',
]);
const SENSITIVE_PROXY_OUTBOUND_HEADERS = new Set([
  'authorization',
  'x-goog-api-key',
  'cf-access-client-id',
  'cf-access-client-secret',
]);

class ProxyTimeoutError extends Error {
  constructor(message = 'Upstream request timed out') {
    super(message);
    this.name = 'ProxyTimeoutError';
  }
}

class ProxyResponseTooLargeError extends Error {
  constructor(message = 'Upstream response too large') {
    super(message);
    this.name = 'ProxyResponseTooLargeError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function sanitizeRetryAfterHeader(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_RETRY_AFTER_HEADER_LENGTH) return null;
  return PRINTABLE_ASCII_HEADER_RE.test(trimmed) ? trimmed : null;
}

function invokeSilently(action: () => unknown): void {
  let result: unknown;
  try {
    result = action();
  } catch {
    return;
  }
  if (
    (typeof result === 'object' || typeof result === 'function') &&
    result !== null &&
    typeof (result as PromiseLike<unknown>).then === 'function'
  ) {
    void Promise.resolve(result).catch(() => {});
  }
}

function closeAsyncIterator(iterator: AsyncIterator<unknown>): void {
  if (typeof iterator.return !== 'function') return;
  invokeSilently(() => iterator.return!());
}

function cancelResponseBody(response: Response | null | undefined): void {
  const body = response?.body;
  if (!body || body.locked || typeof body.cancel !== 'function') return;
  invokeSilently(() => body.cancel());
}

function sendProxyJsonError(res: ServerResponse, status: number, error: string): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('x-keyleaf-proxy', '1');
  res.end(JSON.stringify({ error }));
}

function emitSseErrorFrame(res: ServerResponse, code: 413 | 502 | 504): void {
  if (res.writableEnded) return;
  const message =
    code === 504
      ? 'Upstream stream timed out'
      : code === 413
        ? 'Upstream stream exceeded size limit'
        : 'Upstream stream failed';
  try {
    res.write(`\n\ndata: ${JSON.stringify({ error: { code, message } })}\n\n`);
  } catch {
    // Socket already closed
  }
}

function resolveSseErrorCode(timedOut: boolean, err: unknown): 413 | 502 | 504 {
  if (err instanceof ProxyResponseTooLargeError) return 413;
  return timedOut || err instanceof ProxyTimeoutError ? 504 : 502;
}

function raceProxyTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    onTimeout();
    void promise.then(
      (value) => {
        onLateResolve?.(value);
      },
      () => {},
    );
    return Promise.reject(new ProxyTimeoutError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout();
      void promise.catch(() => {});
      reject(new ProxyTimeoutError());
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) {
          onLateResolve?.(value);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function writeSseChunkWithBackpressure(
  res: ServerResponse,
  chunk: Uint8Array,
  waitMs: number,
  signal: AbortSignal,
  isClientClosed: () => boolean,
  onTimeout: () => void,
): Promise<void> {
  if (res.writableEnded || isClientClosed()) return;
  const canContinue = res.write(chunk);
  if (canContinue !== false || typeof res.once !== 'function') return;
  if (res.writableEnded || isClientClosed() || signal.aborted) return;

  let onDrain!: () => void;
  let onClose!: () => void;
  let onAbort!: () => void;
  const drainPromise = new Promise<void>((resolve, reject) => {
    onDrain = () => resolve();
    onClose = () => resolve();
    onAbort = () => {
      if (isClientClosed()) {
        resolve();
      } else {
        reject(new ProxyTimeoutError());
      }
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await raceProxyTimeout(drainPromise, waitMs, onTimeout);
  } finally {
    if (typeof res.off === 'function') {
      res.off('drain', onDrain);
      res.off('close', onClose);
    } else if (typeof res.removeListener === 'function') {
      res.removeListener('drain', onDrain);
      res.removeListener('close', onClose);
    }
    signal.removeEventListener('abort', onAbort);
  }
}

async function readResponseTextWithCap(
  upstream: Response,
  maxBytes: number,
  getRemainingMs: () => number,
  onTimeout: () => void,
  onBodyClaimed: () => void,
): Promise<string> {
  const body = upstream.body;
  if (body && typeof body.getReader === 'function') {
    onBodyClaimed();
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    let text = '';
    let doneReading = false;
    try {
      while (true) {
        const { value, done } = await raceProxyTimeout(reader.read(), getRemainingMs(), onTimeout);
        if (done) {
          doneReading = true;
          text += decoder.decode();
          break;
        }
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            throw new ProxyResponseTooLargeError();
          }
          text += decoder.decode(value, { stream: true });
        }
      }
      return text;
    } finally {
      if (!doneReading) {
        void reader.cancel().catch(() => {});
      }
    }
  }

  if (body && typeof (body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function') {
    onBodyClaimed();
    const iterator = (body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    let text = '';
    let doneReading = false;
    try {
      while (true) {
        const step = await raceProxyTimeout(iterator.next(), getRemainingMs(), onTimeout);
        if (step.done) {
          doneReading = true;
          text += decoder.decode();
          break;
        }
        if (step.value) {
          const chunk =
            step.value instanceof Uint8Array ? step.value : Buffer.from(step.value);
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            throw new ProxyResponseTooLargeError();
          }
          text += decoder.decode(chunk, { stream: true });
        }
      }
      return text;
    } finally {
      if (!doneReading) {
        closeAsyncIterator(iterator);
      }
    }
  }

  const text = await raceProxyTimeout(upstream.text(), getRemainingMs(), onTimeout);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ProxyResponseTooLargeError();
  }
  return text;
}

export function handleAiProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
  fetchImpl: typeof fetch = fetch,
  timeouts?: AiProxyTimeouts,
): void {
  if (req.url !== AI_PROXY_PATH || req.method !== 'POST') {
    next();
    return;
  }
  if (!isLocalAiRequest(req)) {
    sendProxyJsonError(res, 403, 'Cross-site proxy requests are not allowed');
    return;
  }
  const rawContentLength = req.headers['content-length'];
  const declaredLength =
    typeof rawContentLength === 'string'
      ? Number(rawContentLength)
      : Array.isArray(rawContentLength)
        ? Number(rawContentLength[0])
        : Number.NaN;
  if (Number.isFinite(declaredLength) && declaredLength > MAX_AI_PROXY_REQUEST_BYTES) {
    sendProxyJsonError(res, 413, 'Request body too large');
    return;
  }

  const bodyReadTimeoutMs =
    timeouts?.bodyReadTimeoutMs ?? DEFAULT_AI_PROXY_TIMEOUTS.bodyReadTimeoutMs;
  const headersTimeoutMs = timeouts?.headersTimeoutMs ?? DEFAULT_AI_PROXY_TIMEOUTS.headersTimeoutMs;
  const streamIdleTimeoutMs =
    timeouts?.streamIdleTimeoutMs ?? DEFAULT_AI_PROXY_TIMEOUTS.streamIdleTimeoutMs;
  const totalTimeoutMs = timeouts?.totalTimeoutMs ?? DEFAULT_AI_PROXY_TIMEOUTS.totalTimeoutMs;

  if (!Number.isFinite(bodyReadTimeoutMs) || bodyReadTimeoutMs <= 0) {
    sendProxyJsonError(res, 408, 'Request body read timed out');
    return;
  }

  const abortController = new AbortController();
  let requestEnded = false;
  let inboundClosed = false;
  let clientClosed = false;
  let bodyReadTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  const clearBodyReadTimer = () => {
    if (bodyReadTimer !== null) {
      clearTimeout(bodyReadTimer);
      bodyReadTimer = null;
    }
  };
  const clearTotalTimer = () => {
    if (totalTimer !== null) {
      clearTimeout(totalTimer);
      totalTimer = null;
    }
  };

  const chunks: Buffer[] = [];
  let receivedBytes = 0;

  bodyReadTimer = setTimeout(() => {
    if (requestEnded || inboundClosed) return;
    inboundClosed = true;
    chunks.length = 0;
    abortController.abort();
    sendProxyJsonError(res, 408, 'Request body read timed out');
  }, bodyReadTimeoutMs);
  bodyReadTimer.unref?.();

  res.on?.('close', () => {
    clearBodyReadTimer();
    clearTotalTimer();
    if (!res.writableEnded) {
      clientClosed = true;
      abortController.abort();
    }
  });
  req.on('close', () => {
    if (!res.writableEnded && (!requestEnded || !req.socket || req.socket.destroyed)) {
      clientClosed = true;
      clearBodyReadTimer();
      clearTotalTimer();
      abortController.abort();
    }
  });
  req.on('error', () => {
    clientClosed = true;
    inboundClosed = true;
    chunks.length = 0;
    clearBodyReadTimer();
    clearTotalTimer();
    abortController.abort();
    if (!res.writableEnded) {
      if (!res.headersSent) {
        sendProxyJsonError(res, 400, 'Request stream failed');
      } else {
        res.end();
      }
    }
  });

  req.on('data', (chunk: Buffer | Uint8Array | string) => {
    if (inboundClosed || requestEnded || clientClosed || res.writableEnded) return;
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.from(chunk);
    receivedBytes += buf.byteLength;
    if (receivedBytes > MAX_AI_PROXY_REQUEST_BYTES) {
      inboundClosed = true;
      chunks.length = 0;
      clearBodyReadTimer();
      sendProxyJsonError(res, 413, 'Request body too large');
      return;
    }
    chunks.push(buf);
  });
  req.on('end', () => {
    clearBodyReadTimer();
    requestEnded = true;
    if (inboundClosed || clientClosed || res.writableEnded) return;
    void (async () => {
      const deadlineAt = Date.now() + totalTimeoutMs;
      let timedOut = false;
      let upstreamResponse: Response | null = null;
      let upstreamBodyConsumed = false;
      if (Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0) {
        totalTimer = setTimeout(() => {
          timedOut = true;
          abortController.abort();
        }, totalTimeoutMs);
      } else {
        timedOut = true;
        abortController.abort();
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        chunks.length = 0;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          sendProxyJsonError(res, 400, 'Invalid proxy request body');
          return;
        }
        if (!isPlainObject(parsed)) {
          sendProxyJsonError(res, 400, 'Invalid proxy request body');
          return;
        }
        const validation = validateAiProxyTargetUrl(parsed.targetUrl);
        if (!validation.ok) {
          sendProxyJsonError(res, validation.status, validation.error);
          return;
        }
        if (parsed.body !== undefined && typeof parsed.body !== 'string') {
          sendProxyJsonError(res, 400, 'Invalid proxy request body');
          return;
        }
        if (parsed.headers !== undefined && !isPlainObject(parsed.headers)) {
          sendProxyJsonError(res, 400, 'Invalid proxy request headers');
          return;
        }
        const parsedTargetUrl = new URL(validation.url);
        const canForwardCredentials =
          parsedTargetUrl.protocol === 'https:' || isLoopbackProxyHost(parsedTargetUrl.hostname);
        const upstreamHeaders = new Headers();
        if (parsed.headers !== undefined) {
          for (const [rawKey, rawVal] of Object.entries(parsed.headers)) {
            if (typeof rawVal !== 'string') {
              sendProxyJsonError(res, 400, 'Invalid proxy request headers');
              return;
            }
            const lowerKey = rawKey.toLowerCase();
            if (!ALLOWED_PROXY_OUTBOUND_HEADERS.has(lowerKey)) continue;
            if (!canForwardCredentials && SENSITIVE_PROXY_OUTBOUND_HEADERS.has(lowerKey)) continue;
            try {
              upstreamHeaders.set(lowerKey, rawVal);
            } catch {
              sendProxyJsonError(res, 400, 'Invalid proxy request headers');
              return;
            }
          }
        }
        if (!upstreamHeaders.has('content-type')) {
          upstreamHeaders.set('content-type', 'application/json');
        }
        upstreamHeaders.set(PROXY_HOP_HEADER, '1');

        const upstream = await raceProxyTimeout(
          fetchImpl(validation.url, {
            method: 'POST',
            headers: upstreamHeaders,
            body: parsed.body ?? '{}',
            redirect: 'manual',
            signal: abortController.signal,
          }),
          Math.min(headersTimeoutMs, deadlineAt - Date.now()),
          () => {
            timedOut = true;
            abortController.abort();
          },
          (lateRes) => {
            cancelResponseBody(lateRes);
          },
        );
        upstreamResponse = upstream;
        if (clientClosed || res.writableEnded) {
          cancelResponseBody(upstream);
          upstreamBodyConsumed = true;
          return;
        }

        const contentType = upstream.headers.get('content-type') ?? 'application/json';
        const retryAfter = upstream.headers.get('retry-after');
        if (
          upstream.status >= 200 &&
          upstream.status < 300 &&
          /text\/event-stream/i.test(contentType) &&
          upstream.body
        ) {
          res.statusCode = upstream.status;
          res.setHeader('Content-Type', contentType);
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          res.setHeader('Connection', 'keep-alive');
          res.setHeader('X-Accel-Buffering', 'no');
          res.setHeader('x-keyleaf-proxy', '1');
          res.flushHeaders?.();

          const triggerTimeout = () => {
            timedOut = true;
            abortController.abort();
          };

          if (typeof upstream.body.getReader === 'function') {
            upstreamBodyConsumed = true;
            const reader = upstream.body.getReader();
            let streamDone = false;
            let totalStreamBytes = 0;
            try {
              while (!res.writableEnded && !clientClosed) {
                const waitMs = Math.min(streamIdleTimeoutMs, deadlineAt - Date.now());
                const { value, done } = await raceProxyTimeout(
                  reader.read(),
                  waitMs,
                  triggerTimeout,
                );
                if (done) {
                  streamDone = true;
                  break;
                }
                if (value && !res.writableEnded && !clientClosed) {
                  totalStreamBytes += value.byteLength;
                  if (totalStreamBytes > MAX_AI_PROXY_RESPONSE_BYTES) {
                    abortController.abort();
                    throw new ProxyResponseTooLargeError();
                  }
                  await writeSseChunkWithBackpressure(
                    res,
                    value,
                    Math.min(streamIdleTimeoutMs, deadlineAt - Date.now()),
                    abortController.signal,
                    () => clientClosed,
                    triggerTimeout,
                  );
                }
              }
            } catch (streamErr) {
              if (!clientClosed && !res.writableEnded) {
                emitSseErrorFrame(res, resolveSseErrorCode(timedOut, streamErr));
              }
            } finally {
              if (!streamDone) {
                void reader.cancel().catch(() => {});
              }
              if (!res.writableEnded) res.end();
            }
            return;
          }

          upstreamBodyConsumed = true;
          const iterator = (
            upstream.body as unknown as AsyncIterable<Uint8Array>
          )[Symbol.asyncIterator]();
          let streamDone = false;
          let iterStreamBytes = 0;
          try {
            while (!res.writableEnded && !clientClosed) {
              const waitMs = Math.min(streamIdleTimeoutMs, deadlineAt - Date.now());
              const step = await raceProxyTimeout(iterator.next(), waitMs, triggerTimeout);
              if (step.done) {
                streamDone = true;
                break;
              }
              if (step.value && !res.writableEnded && !clientClosed) {
                const rawChunk =
                  step.value instanceof Uint8Array ? step.value : Buffer.from(step.value);
                iterStreamBytes += rawChunk.byteLength;
                if (iterStreamBytes > MAX_AI_PROXY_RESPONSE_BYTES) {
                  abortController.abort();
                  throw new ProxyResponseTooLargeError();
                }
                await writeSseChunkWithBackpressure(
                  res,
                  rawChunk,
                  Math.min(streamIdleTimeoutMs, deadlineAt - Date.now()),
                  abortController.signal,
                  () => clientClosed,
                  triggerTimeout,
                );
              }
            }
          } catch (streamErr) {
            if (!clientClosed && !res.writableEnded) {
              emitSseErrorFrame(res, resolveSseErrorCode(timedOut, streamErr));
            }
          } finally {
            if (!streamDone) {
              closeAsyncIterator(iterator);
            }
            if (!res.writableEnded) res.end();
          }
          return;
        }
        const text = await readResponseTextWithCap(
          upstream,
          MAX_AI_PROXY_RESPONSE_BYTES,
          () => deadlineAt - Date.now(),
          () => {
            timedOut = true;
            abortController.abort();
          },
          () => {
            upstreamBodyConsumed = true;
          },
        );
        res.statusCode = upstream.status;
        res.setHeader('Content-Type', contentType);
        if (upstream.status === 429 || upstream.status === 503) {
          const safeRetryAfter = sanitizeRetryAfterHeader(retryAfter);
          if (safeRetryAfter) {
            res.setHeader('Retry-After', safeRetryAfter);
          }
        }
        res.setHeader('x-keyleaf-proxy', '1');
        res.end(text);
      } catch (err) {
        if (!upstreamBodyConsumed) {
          cancelResponseBody(upstreamResponse);
        }
        if (res.headersSent || res.writableEnded) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (timedOut || err instanceof ProxyTimeoutError) {
          sendProxyJsonError(res, 504, 'Upstream request timed out');
          return;
        }
        sendProxyJsonError(
          res,
          502,
          err instanceof Error ? err.message : 'Upstream unreachable',
        );
      } finally {
        clearTotalTimer();
      }
    })();
  });
}

export function isPreviewAiProxyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.E2E_ALLOW_LOCAL_AI_PROXY === '1';
}

export function pcAiProxyPlugin(env: NodeJS.ProcessEnv = process.env): Plugin {
  return {
    name: 'keyleaf-ai-proxy',
    configureServer(server) {
      server.middlewares.use((req, res, next) => handleAiProxyRequest(req, res, next));
    },
    configurePreviewServer(server) {
      if (!isPreviewAiProxyEnabled(env)) {
        return;
      }
      server.middlewares.use((req, res, next) => handleAiProxyRequest(req, res, next));
    },
  };
}

function fileSummaryPlugin(env: NodeJS.ProcessEnv): Plugin {
  const summarize = createFileSummaryMiddleware(env.GEMINI_API_KEY, fetch, {
    ffmpeg: env.KEYLEAF_FFMPEG_PATH,
    ffprobe: env.KEYLEAF_FFPROBE_PATH,
  });
  return {
    name: 'keyleaf-file-summary',
    configureServer(server) {
      server.middlewares.use(summarize);
    },
    configurePreviewServer(server) {
      if (!isPreviewAiProxyEnabled()) return;
      server.middlewares.use(summarize);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, path.resolve(__dirname, '..'), ['GEMINI_', 'KEYLEAF_FF']);
  const devProxyTarget = process.env.VITE_DEV_PROXY_TARGET?.trim();
  return {
    base: './',
    plugins: [
      react(),
      tailwindcss(),
      pcAiProxyPlugin(),
      fileSummaryPlugin(env),
      mirrorDistBundle(),
    ],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      ...(devProxyTarget
        ? {
            proxy: {
              '/v1': {
                target: devProxyTarget,
                changeOrigin: true,
              },
            },
          }
        : {}),
    },
    preview: {
      host: '127.0.0.1',
      port: 4173,
      strictPort: true,
    },
    build: {
      outDir: androidWebAssetsDir,
      emptyOutDir: true,
      assetsDir: 'assets',
      target: 'es2022',
      sourcemap: false,
    },
  };
});
