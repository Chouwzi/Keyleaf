import type { AppSettings, TestConnectionResultPayload } from '../types';
import { extractStreamingVerbatimHeard } from './pcAiPipeline';
import { noteReasoning } from './pcDebugLog';
import { sendWithThinkingOff } from './pcAiRequestOptions';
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

function extractMessageContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) =>
        p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
          ? (p as { text: string }).text
          : '',
      )
      .join('');
  }
  return '';
}

interface SseStreamState {
  accumulated: string;
  lastVerbatim: string;
  verbatimClosed: boolean;
  onPartialVerbatim?: (text: string) => void;
}

function processSseDataLine(rawLine: string, state: SseStreamState): void {
  const trimmed = rawLine.trim();
  if (!trimmed || !trimmed.startsWith('data:')) return;
  const payloadStr = trimmed.slice(5).trim();
  if (!payloadStr || payloadStr === '[DONE]') return;

  let chunkJson: Record<string, unknown>;
  try {
    chunkJson = JSON.parse(payloadStr) as Record<string, unknown>;
  } catch {
    return;
  }

  if (chunkJson.error && !state.accumulated) {
    throw new Error('Server had a temporary problem. Please try again.');
  }

  const choices = Array.isArray(chunkJson.choices) ? chunkJson.choices : [];
  const first = (choices[0] ?? null) as Record<string, unknown> | null;
  const delta = (first?.delta ?? first?.message ?? null) as Record<string, unknown> | null;
  // Reasoning text is ignored, only noted for debugging
  const reasoning = delta?.reasoning_content ?? delta?.reasoning; if (typeof reasoning === 'string') noteReasoning(reasoning.length);
  const piece = extractMessageContentText(delta?.content);
  if (!piece) return;

  state.accumulated += piece;
  if (state.onPartialVerbatim && !state.verbatimClosed) {
    const v = extractStreamingVerbatimHeard(state.accumulated);
    if (v.text.trim().length > 0 && v.text !== state.lastVerbatim) {
      state.lastVerbatim = v.text;
      state.onPartialVerbatim(v.text);
    }
    if (v.complete) state.verbatimClosed = true;
  }
}

function parseJsonCompletionBody(rawText: string): string {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    throw new Error('Server returned an unexpected response.');
  }
  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  const first = (choices[0] ?? null) as Record<string, unknown> | null;
  const msg = (first?.message ?? null) as Record<string, unknown> | null;
  const rawContent = extractMessageContentText(msg?.content);
  if (!rawContent.trim()) {
    throw new Error('Server returned an unexpected response.');
  }
  return rawContent;
}

export interface PcAiClientLike {
  testConnection(settings: AppSettings): Promise<TestConnectionResultPayload>;
  completeAudioChunk(
    settings: AppSettings,
    systemPrompt: string,
    userContext: string,
    wavBytes: Uint8Array,
    onPartialVerbatim?: (text: string) => void,
  ): Promise<{ rawContent: string; latencyMs: number }>;
  completeTranscriptChunk?(
    settings: AppSettings,
    systemPrompt: string,
    userContext: string,
    onPartialVerbatim?: (text: string) => void,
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

  private sendViaProxyOrDirect(
    targetUrl: string, settings: AppSettings, payload: Record<string, unknown>, acceptStream: boolean,
  ): Promise<Response> {
    return sendWithThinkingOff((p) => this.postJson(targetUrl, settings, p, acceptStream), payload);
  }

  private async postJson(
    targetUrl: string,
    settings: AppSettings,
    payload: Record<string, unknown>,
    acceptStream: boolean,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: acceptStream ? 'text/event-stream, application/json' : 'application/json',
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
      let proxyRes: Response | null = null;
      try {
        proxyRes = await this.fetchImpl('/__ai_proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetUrl, headers, body: bodyStr }),
        });
      } catch {
        proxyRes = null;
      }
      if (
        proxyRes &&
        (proxyRes.status !== 404 || proxyRes.headers?.get?.('x-voicenote-proxy') === '1')
      ) {
        return proxyRes;
      }
    }

    return this.fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: bodyStr,
    });
  }

  private async executeWithFormatFallback(
    targetUrl: string,
    settings: AppSettings,
    buildPayload: (withJsonFormat: boolean) => Record<string, unknown>,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const t0 = performance.now();
    let res = await this.sendViaProxyOrDirect(targetUrl, settings, buildPayload(true), false);
    let bodyText = await res.text();
    if ((res.status === 400 && /response_format/i.test(bodyText)) || res.status >= 500) {
      res = await this.sendViaProxyOrDirect(targetUrl, settings, buildPayload(false), false);
      bodyText = await res.text();
    }
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    if (res.status < 200 || res.status >= 300) {
      throw new Error(mapStatusToPlainError(res.status));
    }
    return { rawContent: parseJsonCompletionBody(bodyText), latencyMs };
  }

  private async executeStreamingWithFallback(
    targetUrl: string,
    settings: AppSettings,
    buildPayload: (withJsonFormat: boolean, withStream: boolean) => Record<string, unknown>,
    onPartialVerbatim?: (text: string) => void,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const t0 = performance.now();
    let withFormat = true;
    let withStream = true;
    let res = await this.sendViaProxyOrDirect(
      targetUrl,
      settings,
      buildPayload(withFormat, withStream),
      true,
    );

    if (res.status === 400) {
      const errText = await res.text();
      if (/response_format|stream/i.test(errText)) {
        if (/response_format/i.test(errText)) withFormat = false;
        if (/stream/i.test(errText)) withStream = false;
        res = await this.sendViaProxyOrDirect(
          targetUrl,
          settings,
          buildPayload(withFormat, withStream),
          withStream,
        );
        if (res.status === 400 && (withFormat || withStream)) {
          res = await this.sendViaProxyOrDirect(
            targetUrl,
            settings,
            buildPayload(false, false),
            false,
          );
        }
      }
    }

    if (res.status >= 500) res = await this.sendViaProxyOrDirect(targetUrl, settings, buildPayload(false, false), false);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(mapStatusToPlainError(res.status));
    }

    const contentType = res.headers?.get?.('content-type') ?? '';
    const state: SseStreamState = {
      accumulated: '',
      lastVerbatim: '',
      verbatimClosed: false,
      onPartialVerbatim,
    };

    if (
      /text\/event-stream/i.test(contentType) &&
      res.body &&
      typeof res.body.getReader === 'function'
    ) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let lineBuf = '';
      while (true) {
        const { value, done } = await reader.read();
        lineBuf += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = done ? '' : (lines.pop() ?? '');
        for (const line of lines) {
          processSseDataLine(line, state);
        }
        if (done) break;
      }
      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      if (!state.accumulated.trim()) {
        throw new Error('Server returned an unexpected response.');
      }
      return { rawContent: state.accumulated, latencyMs };
    }

    const rawText = await res.text();
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    if (/text\/event-stream/i.test(contentType) || /^\s*data:\s*(\{|\[DONE\])/m.test(rawText)) {
      for (const line of rawText.split(/\r?\n/)) {
        processSseDataLine(line, state);
      }
      if (!state.accumulated.trim()) {
        throw new Error('Server returned an unexpected response.');
      }
      return { rawContent: state.accumulated, latencyMs };
    }

    const rawContent = parseJsonCompletionBody(rawText);
    if (onPartialVerbatim) {
      const v = extractStreamingVerbatimHeard(rawContent);
      if (v.text.trim().length > 0) onPartialVerbatim(v.text);
    }
    return { rawContent, latencyMs };
  }

  async testConnection(settings: AppSettings): Promise<TestConnectionResultPayload> {
    const t0 = performance.now();
    const url = normalizeCompletionsUrl(settings.baseUrl);
    const model = settings.liveModel.trim();
    if (!url) {
      return { ok: false, latencyMs: 0, model, error: 'Enter a valid server address.' };
    }
    if (!model) {
      return { ok: false, latencyMs: 0, model: '', error: 'Enter a fast note mode name.' };
    }

    try {
      const result = await this.executeWithFormatFallback(url, settings, () => ({
        model,
        messages: [{ role: 'user', content: 'Reply with only the word OK' }],
      }));
      return { ok: true, latencyMs: result.latencyMs, model, error: null };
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
    onPartialVerbatim?: (text: string) => void,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) throw new Error('Enter a valid server address.');
    const model = settings.liveModel.trim();
    if (!model) throw new Error('Enter a fast note mode name.');
    const b64 = uint8ToBase64(wavBytes);

    return this.executeStreamingWithFallback(
      url,
      settings,
      (withFormat, withStream) => ({
        model,
        temperature: 0.2,
        ...(withStream ? { stream: true } : {}),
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
      }),
      onPartialVerbatim,
    );
  }

  async completeTranscriptChunk(
    settings: AppSettings,
    systemPrompt: string,
    userContext: string,
    onPartialVerbatim?: (text: string) => void,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) throw new Error('Enter a valid server address.');
    const model = settings.liveModel.trim();
    if (!model) throw new Error('Enter a fast note mode name.');
    return this.executeStreamingWithFallback(
      url,
      settings,
      (withFormat, withStream) => ({
        model,
        temperature: 0.2,
        ...(withStream ? { stream: true } : {}),
        ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContext },
        ],
      }),
      onPartialVerbatim,
    );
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

    return this.executeStreamingWithFallback(url, settings, (withFormat, withStream) => ({
      model,
      temperature: 0.2,
      ...(withStream ? { stream: true } : {}),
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
      const result = await this.executeStreamingWithFallback(url, settings, (_withFormat, withStream) => ({
        model,
        temperature: 0.25,
        ...(withStream ? { stream: true } : {}),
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
