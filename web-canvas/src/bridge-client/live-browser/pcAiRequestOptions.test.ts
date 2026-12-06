import { afterEach, describe, expect, it, vi } from 'vitest';

type OptionsModule = typeof import('./pcAiRequestOptions');

/** `thinkingParamsRejected` is module state, so each test imports a fresh copy. */
async function loadModule(): Promise<OptionsModule> {
  vi.resetModules();
  return import('./pcAiRequestOptions');
}

type SendFn = (payload: Record<string, unknown>) => Promise<Response>;

function jsonResponse(status: number, body = '{}'): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
}

function payloadOf(send: { mock: { calls: unknown[][] } }, index = 0): Record<string, unknown> {
  return send.mock.calls[index]![0] as Record<string, unknown>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pcAiRequestOptions — thinking-off payload', () => {
  it('sends every known thinking-off field alongside the original payload', async () => {
    const { sendWithThinkingOff, THINKING_OFF } = await loadModule();
    const send = vi.fn<SendFn>(async () => jsonResponse(200));

    await sendWithThinkingOff(send, { model: 'deepseek-chat', stream: true, messages: [] });

    expect(send).toHaveBeenCalledTimes(1);
    const payload = payloadOf(send);
    expect(payload.model).toBe('deepseek-chat');
    expect(payload.stream).toBe(true);
    expect(payload.reasoning_effort).toBe(THINKING_OFF.reasoning_effort);
    expect(payload.thinking).toEqual({ type: 'disabled' });
    expect(payload.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it('retries the plain payload once on HTTP 400 and remembers the rejection', async () => {
    const { sendWithThinkingOff } = await loadModule();
    const send = vi
      .fn<SendFn>()
      .mockResolvedValueOnce(jsonResponse(400, 'unknown field reasoning_effort'))
      .mockResolvedValueOnce(jsonResponse(200));

    const res = await sendWithThinkingOff(send, { model: 'deepseek-chat' });
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
    expect('reasoning_effort' in payloadOf(send, 0)).toBe(true);
    expect('reasoning_effort' in payloadOf(send, 1)).toBe(false);

    // The server already rejected the extra fields: later calls skip them entirely.
    const send2 = vi.fn<SendFn>(async () => jsonResponse(200));
    await sendWithThinkingOff(send2, { model: 'deepseek-chat' });
    expect(send2).toHaveBeenCalledTimes(1);
    expect('reasoning_effort' in payloadOf(send2)).toBe(false);
  });

  it('keeps trying the thinking-off payload while the server answers 400 to both attempts', async () => {
    const { sendWithThinkingOff } = await loadModule();
    const send = vi.fn<SendFn>(async () => jsonResponse(400, 'bad request'));

    const res = await sendWithThinkingOff(send, { model: 'deepseek-chat' });
    expect(res.status).toBe(400);
    expect(send).toHaveBeenCalledTimes(2);

    // Not remembered as rejected, so the next call still tries thinking-off first.
    const send2 = vi.fn<SendFn>(async () => jsonResponse(200));
    await sendWithThinkingOff(send2, { model: 'deepseek-chat' });
    expect('reasoning_effort' in payloadOf(send2)).toBe(true);
  });

  it('does not retry on non-400 failures and rethrows network errors', async () => {
    const { sendWithThinkingOff } = await loadModule();
    const unauthorized = vi.fn<SendFn>(async () => jsonResponse(401, 'nope'));
    await expect(sendWithThinkingOff(unauthorized, { model: 'm' })).resolves.toHaveProperty('status', 401);
    expect(unauthorized).toHaveBeenCalledTimes(1);

    const failing = vi.fn<SendFn>(async () => {
      throw new Error('socket hang up');
    });
    await expect(sendWithThinkingOff(failing, { model: 'm' })).rejects.toThrow('socket hang up');
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('returns the original Response object so callers can still read the body', async () => {
    const { sendWithThinkingOff } = await loadModule();
    const original = jsonResponse(200, '{"ok":true}');
    const res = await sendWithThinkingOff(async () => original, { model: 'm' });
    expect(res).toBe(original);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });
});
