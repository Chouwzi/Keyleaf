import { describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '../types';
import { PcAiClient } from './pcAiClient';

const settings: AppSettings = {
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  apiKey: 'test-key',
  liveModel: 'models/gemini-2.5-flash',
  consolidatorModel: 'models/gemini-2.5-flash',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
  thinkingEffortMode: 'custom',
  customThinkingEffort: '-1',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PcAiClient thinking fallback and Gemini endpoint routing', () => {
  it('retries once without thinking after a 422 and routes the Gemini OpenAI endpoint correctly', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'Unsupported thinking option' }, 422))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));
    const client = new PcAiClient({ fetchImpl });

    await expect(client.consolidateDrafts(settings, 'summarize', '[]')).resolves.toMatchObject({
      rawContent: '{"ok":true}',
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [first, second] = fetchImpl.mock.calls;
    expect(first?.[0]).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(JSON.parse(String(first?.[1]?.body)).extra_body.google.thinking_config.thinking_budget).toBe(-1);
    expect(JSON.parse(String(second?.[1]?.body))).not.toHaveProperty('extra_body');
    expect(JSON.parse(String(second?.[1]?.body))).not.toHaveProperty('reasoning_effort');
  });

  it('keeps thinking options off quick connection checks', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: 'OK' } }] }),
    );
    const client = new PcAiClient({ fetchImpl });
    await expect(client.testConnection(settings)).resolves.toMatchObject({ ok: true });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).not.toHaveProperty('reasoning_effort');
  });
});
