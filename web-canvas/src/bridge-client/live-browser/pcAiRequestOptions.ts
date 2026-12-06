import { debugLog } from './pcDebugLog';

/**
 * Asks reasoning models to skip their thinking phase (faster, cheaper, no <think> text).
 * Different gateways use different field names; unknown ones are ignored by most servers.
 * A server that answers 400 to them gets the plain payload instead, and we remember that.
 */
export const THINKING_OFF: Record<string, unknown> = {
  reasoning_effort: 'none',
  thinking: { type: 'disabled' },
  chat_template_kwargs: { enable_thinking: false },
};

let thinkingParamsRejected = false;

async function logged(
  send: (payload: Record<string, unknown>) => Promise<Response>,
  payload: Record<string, unknown>,
): Promise<Response> {
  const t0 = performance.now();
  const meta = {
    model: payload.model, stream: payload.stream === true, json: Boolean(payload.response_format),
    thinkingOff: 'reasoning_effort' in payload, bytes: JSON.stringify(payload).length,
  };
  try {
    const res = await send(payload);
    const ms = Math.round(performance.now() - t0);
    const body = res.ok ? '' : (await res.clone().text().catch(() => '')).slice(0, 400);
    debugLog(res.ok ? 'ai.response' : 'ai.error', { ...meta, status: res.status, ms, body: body || undefined });
    return res;
  } catch (err) {
    debugLog('ai.network_error', { ...meta, ms: Math.round(performance.now() - t0), err: String(err) });
    throw err;
  }
}

export async function sendWithThinkingOff(
  send: (payload: Record<string, unknown>) => Promise<Response>,
  payload: Record<string, unknown>,
): Promise<Response> {
  if (thinkingParamsRejected) return logged(send, payload);
  const res = await logged(send, { ...payload, ...THINKING_OFF });
  if (res.status !== 400) return res;
  const retry = await logged(send, payload);
  if (retry.status !== 400) thinkingParamsRejected = true;
  debugLog('ai.thinking_params', { rejectedByServer: retry.status !== 400 });
  return retry;
}
