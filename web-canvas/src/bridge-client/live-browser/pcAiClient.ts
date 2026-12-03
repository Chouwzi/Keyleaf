import type { AppSettings, TestConnectionResultPayload } from '../types';
import { cleanTutorAnswer, type TutorChatMessage } from './pcTutorChat';

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function normalizeCompletionsUrl(rawBaseUrl: string): string | null {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  let target = trimmed;
  if (!target.endsWith('/chat/completions')) {
    target = target.endsWith('/v1')
      ? `${target}/chat/completions`
      : `${target}/v1/chat/completions`;
  }
  try {
    const parsed = new URL(target);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function mapStatusToPlainError(status: number): string {
  if (status === 401) return 'Invalid access key.';
  if (status === 403) return 'Access denied. Check your access key.';
  if (status === 404) return 'Selected note mode was not found on the server.';
  if (status === 429) return 'Server is busy right now. Please try again shortly.';
  if (status >= 500) return 'Server had a temporary problem. Please try again.';
  return 'Server returned an unexpected response.';
}

export interface PcAiClientLike {
  testConnection(settings: AppSettings): Promise<TestConnectionResultPayload>;
  completeAudioChunk(
    settings: AppSettings,
    systemPrompt: string,
    userContext: string,
    wavBytes: Uint8Array,
  ): Promise<{ rawContent: string; latencyMs: number }>;
  consolidateDrafts(
    settings: AppSettings,
    systemPrompt: string,
    draftsJson: string,
  ): Promise<{ rawContent: string; latencyMs: number }>;
  askLectureQuestion?(
    settings: AppSettings,
    messages: readonly TutorChatMessage[],
  ): Promise<{ answerMd: string; latencyMs: number }>;
}

export class PcAiClient implements PcAiClientLike {
  private readonly fetchImpl: typeof fetch;

  constructor(options: { fetchImpl?: typeof fetch } = {}) {
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  }

  private async postJsonViaProxyOrDirect(
    targetUrl: string,
    settings: AppSettings,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (settings.apiKey.trim()) {
      headers.Authorization = `Bearer ${settings.apiKey.trim()}`;
    }
    if (settings.cfAccessClientId.trim()) {
      headers['CF-Access-Client-Id'] = settings.cfAccessClientId.trim();
    }
    if (settings.cfAccessClientSecret.trim()) {
      headers['CF-Access-Client-Secret'] = settings.cfAccessClientSecret.trim();
    }

    const bodyStr = JSON.stringify(payload);

    if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
      try {
        const proxyRes = await this.fetchImpl('/__ai_proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            targetUrl,
            headers,
            body: bodyStr,
          }),
        });
        if (proxyRes.status !== 404 || proxyRes.headers.get('x-voicenote-proxy') === '1') {
          const text = await proxyRes.text();
          return { status: proxyRes.status, text };
        }
      } catch {
        // Fall through to direct fetch
      }
    }

    const directRes = await this.fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: bodyStr,
    });
    const text = await directRes.text();
    return { status: directRes.status, text };
  }

  private async executeWithFormatFallback(
    targetUrl: string,
    settings: AppSettings,
    buildPayload: (withJsonFormat: boolean) => Record<string, unknown>,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const t0 = performance.now();
    let res = await this.postJsonViaProxyOrDirect(targetUrl, settings, buildPayload(true));
    if (res.status === 400 && /response_format/i.test(res.text)) {
      res = await this.postJsonViaProxyOrDirect(targetUrl, settings, buildPayload(false));
    }
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    if (res.status < 200 || res.status >= 300) {
      throw new Error(mapStatusToPlainError(res.status));
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(res.text) as Record<string, unknown>;
    } catch {
      throw new Error('Server returned an unexpected response.');
    }
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = (choices[0] ?? null) as Record<string, unknown> | null;
    const msg = (first?.message ?? null) as Record<string, unknown> | null;
    const content = msg?.content;
    const rawContent =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((p) =>
                p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
                  ? (p as { text: string }).text
                  : '',
              )
              .join('')
          : '';
    if (!rawContent.trim()) {
      throw new Error('Server returned an unexpected response.');
    }
    return { rawContent, latencyMs };
  }

  async testConnection(settings: AppSettings): Promise<TestConnectionResultPayload> {
    const t0 = performance.now();
    const url = normalizeCompletionsUrl(settings.baseUrl);
    const model = settings.liveModel.trim();
    if (!url) {
      return {
        ok: false,
        latencyMs: 0,
        model,
        error: 'Enter a valid server address.',
      };
    }
    if (!model) {
      return {
        ok: false,
        latencyMs: 0,
        model: '',
        error: 'Enter a fast note mode name.',
      };
    }

    try {
      const result = await this.executeWithFormatFallback(url, settings, () => ({
        model,
        messages: [{ role: 'user', content: 'Reply with only the word OK' }],
      }));
      return {
        ok: true,
        latencyMs: result.latencyMs,
        model,
        error: null,
      };
    } catch (err) {
      const msg =
        err instanceof Error &&
        !err.message.includes('Failed to fetch') &&
        !err.message.includes('Load failed')
          ? err.message
          : 'Could not reach server. Make sure your AI service is running.';
      return {
        ok: false,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        model,
        error: msg,
      };
    }
  }

  async completeAudioChunk(
    settings: AppSettings,
    systemPrompt: string,
    userContext: string,
    wavBytes: Uint8Array,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) throw new Error('Enter a valid server address.');
    const model = settings.liveModel.trim();
    if (!model) throw new Error('Enter a fast note mode name.');
    const b64 = uint8ToBase64(wavBytes);

    return this.executeWithFormatFallback(url, settings, (withFormat) => ({
      model,
      temperature: 0.2,
      ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userContext },
            {
              type: 'input_audio',
              input_audio: {
                data: b64,
                format: 'wav',
              },
            },
          ],
        },
      ],
    }));
  }

  async consolidateDrafts(
    settings: AppSettings,
    systemPrompt: string,
    draftsJson: string,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) throw new Error('Enter a valid server address.');
    const model = settings.consolidatorModel.trim() || settings.liveModel.trim();
    if (!model) throw new Error('Enter a deep summary mode name.');

    return this.executeWithFormatFallback(url, settings, (withFormat) => ({
      model,
      temperature: 0.2,
      ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: draftsJson },
      ],
    }));
  }

  async askLectureQuestion(
    settings: AppSettings,
    messages: readonly TutorChatMessage[],
  ): Promise<{ answerMd: string; latencyMs: number }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) throw new Error('Enter a valid server address.');
    const model = settings.consolidatorModel.trim() || settings.liveModel.trim();
    if (!model) throw new Error('Enter a fast note mode name.');

    try {
      const result = await this.executeWithFormatFallback(url, settings, () => ({
        model,
        temperature: 0.25,
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
      }));
      const answerMd = cleanTutorAnswer(result.rawContent);
      if (!answerMd) {
        throw new Error('Server returned an unexpected response.');
      }
      return { answerMd, latencyMs: result.latencyMs };
    } catch (err) {
      const plain =
        err instanceof Error &&
        !err.message.includes('Failed to fetch') &&
        !err.message.includes('Load failed')
          ? err.message
          : 'Could not reach server. Make sure your AI service is running.';
      throw new Error(plain);
    }
  }
}
