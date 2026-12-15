import type { ControlPlaneStore } from './adminStore';
import type { ErrorSeverity } from './types';

export function createRequestId(): string {
  return crypto.randomUUID();
}

export function sanitizeRouteForLog(rawPath: string): string {
  return rawPath
    .split('?')[0]!
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, 160);
}

export interface StructuredLogPayload {
  requestId: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
  userId?: string | null;
  action?: string | null;
  model?: string | null;
  errorCode?: string | null;
  timestampMs: number;
}

/**
 * Emits structured JSON invocation logs for Cloudflare Workers Observability.
 * Strictly excludes Authorization headers, cookies, provider secrets, passwords, and note text.
 */
export function logStructuredRequest(
  payload: StructuredLogPayload,
  sink: (line: string) => void = (line) => console.log(line),
): void {
  const level = payload.status >= 500 ? 'error' : payload.status >= 400 ? 'warn' : 'info';
  const entry = {
    ts: new Date(payload.timestampMs).toISOString(),
    level,
    requestId: payload.requestId,
    method: payload.method,
    route: sanitizeRouteForLog(payload.route),
    status: payload.status,
    durationMs: Math.max(0, Math.round(payload.durationMs)),
    ...(payload.userId ? { userId: payload.userId } : {}),
    ...(payload.action ? { action: payload.action } : {}),
    ...(payload.model ? { model: payload.model } : {}),
    ...(payload.errorCode ? { errorCode: payload.errorCode } : {}),
  };
  try {
    sink(JSON.stringify(entry));
  } catch {
    // Observability sink failure must never fail a user request.
  }
}

/**
 * Persists a sanitized operational error record (zero raw credentials, tokens, or note content).
 */
export async function recordSanitizedError(
  store: ControlPlaneStore,
  params: {
    requestId: string;
    route: string;
    method: string;
    statusCode: number;
    errorCode: string;
    userId?: string | null;
    modelId?: string | null;
    latencyMs: number;
    summary: string;
    createdAt?: number;
  },
): Promise<void> {
  const severity: ErrorSeverity =
    params.statusCode >= 500 ? 'error' : params.statusCode >= 400 ? 'warn' : 'info';
  try {
    await store.appendErrorLog({
      requestId: params.requestId,
      route: sanitizeRouteForLog(params.route),
      method: params.method.toUpperCase().slice(0, 12),
      statusCode: params.statusCode,
      errorCode: params.errorCode.slice(0, 64),
      severity,
      userId: params.userId ?? null,
      modelId: params.modelId ?? null,
      latencyMs: Math.max(0, Math.round(params.latencyMs)),
      summary: params.summary.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300),
      createdAt: params.createdAt,
    });
  } catch {
    // Never mask the original HTTP response if error logging fails.
  }
}
