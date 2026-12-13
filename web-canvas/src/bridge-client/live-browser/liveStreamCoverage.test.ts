import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleAiProxyRequest,
  pcAiProxyPlugin,
  validateAiProxyTargetUrl,
} from '../../../vite.config';
import {
  extractVisualTitle,
  formatLectureMarkdown,
  parseFormattedAnswerSegments,
  validateChartVisualSpec,
  validateSvgVisualMarkup,
} from '../../shared/noteFormatting';
import type { AppSettings, KotlinToWebMessage, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import { PcAiClient } from './pcAiClient';
import {
  ACOUSTIC_OVERLAP_MS,
  applySanitizedOpsToBlocks,
  buildConsolidationSystemPrompt,
  buildLiveSystemPrompt,
  buildLiveUserContext,
  extractStreamingVerbatimHeard,
  FactCoverageLedger,
  LiveNoteSynthesisEngine,
  parseAiPatchJson,
} from './pcAiPipeline';
import {
  type BrowserAudioSessionCallbacks,
  decodeSavedAudioToSpeechChunks,
  encodePcm16Wav,
} from './pcAudioEngine';
import { PcNotebookStore } from './pcStorage';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const TEST_SETTINGS: AppSettings = {
  baseUrl: 'http://127.0.0.1:8045/v1', apiKey: 'sk-test',
  liveModel: 'gemini-4-hydrogen-low', consolidatorModel: 'gemini-4-hydrogen-medium',
  cfAccessClientId: '', cfAccessClientSecret: '', theme: 'light',
};

function makeMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, v); },
  };
}

function makeMockProxyPair(requestHeaders: IncomingMessage['headers'] = {}) {
  const reqEmitter = new EventEmitter();
  const socket = { remoteAddress: '127.0.0.1', destroyed: false };
  const req = Object.assign(reqEmitter, {
    url: '/__ai_proxy', method: 'POST',
    headers: { host: '127.0.0.1:5173', ...requestHeaders },
    socket,
  }) as unknown as IncomingMessage;
  const headers = new Map<string, string>();
  const writtenChunks: string[] = [];
  const state = { headersFlushed: false, resEnded: false };
  const res = {
    statusCode: 200, writableEnded: false,
    setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v),
    flushHeaders: () => { state.headersFlushed = true; },
    write: (chunk: Uint8Array | string) => {
      writtenChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    },
    end: (body?: string) => {
      if (body) writtenChunks.push(body);
      state.resEnded = true;
      (res as { writableEnded: boolean }).writableEnded = true;
    },
  } as unknown as ServerResponse;
  return { reqEmitter, req, res, headers, writtenChunks, state, socket };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('1. Vite /__ai_proxy zero-buffering SSE pass-through vs JSON compatibility', () => {
  it('flushes headers and pipes text/event-stream chunks immediately before upstream closes, and aborts on client close', async () => {
    let pushUpstreamChunk!: (chunk: Uint8Array) => void;
    let closeUpstream!: () => void;
    let capturedSignal: AbortSignal | undefined;

    const upstreamStream = new ReadableStream<Uint8Array>({
      start(controller) {
        pushUpstreamChunk = (c) => controller.enqueue(c);
        closeUpstream = () => controller.close();
      },
    });
    const fakeFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Response(upstreamStream, {
        status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    const { reqEmitter, req, res, headers, writtenChunks, state, socket } = makeMockProxyPair();
    handleAiProxyRequest(req, res, vi.fn(), fakeFetch);
    reqEmitter.emit('data', Buffer.from(JSON.stringify({
      targetUrl: 'http://127.0.0.1:8045/v1/chat/completions',
      headers: { Accept: 'text/event-stream' }, body: '{"stream":true}',
    })));
    reqEmitter.emit('end');

    await vi.waitFor(() => expect(state.headersFlushed).toBe(true));
    expect(headers.get('x-keyleaf-proxy')).toBe('1');
    expect(headers.get('cache-control')).toContain('no-cache');

    pushUpstreamChunk(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
    await vi.waitFor(() => expect(writtenChunks).toHaveLength(1));
    expect(writtenChunks[0]).toContain('"Hi"');
    expect(state.resEnded).toBe(false);

    socket.destroyed = true;
    reqEmitter.emit('close');
    expect(capturedSignal?.aborted).toBe(true);
    closeUpstream();
    await vi.waitFor(() => expect(state.resEnded).toBe(true));
  });

  it('preserves full-body JSON response behavior for non-SSE upstream calls', async () => {
    const fakeFetch = vi.fn(async () => new Response(
      JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

    const { reqEmitter, req, res, headers, writtenChunks } = makeMockProxyPair({
      origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'same-origin',
    });
    handleAiProxyRequest(req, res, vi.fn(), fakeFetch);
    reqEmitter.emit('data', Buffer.from(JSON.stringify({
      targetUrl: 'http://127.0.0.1:8045/v1/chat/completions',
      headers: { 'X-Keyleaf-Proxy-Hop': 'invalid', Authorization: 'Bearer mock-provider' },
    })));
    reqEmitter.emit('end');

    await vi.waitFor(() => expect(writtenChunks.join('')).toContain('"OK"'));
    expect(headers.get('x-keyleaf-proxy')).toBe('1');
    const [, init] = vi.mocked(fakeFetch).mock.calls[0]!;
    expect(new Headers(init?.headers).get('x-keyleaf-proxy-hop')).toBe('1');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer mock-provider');
  });

  it('refuses an oversized request envelope and an oversized decoded body before calling upstream', async () => {
    // Envelope guard: the raw request body may not grow past the cap.
    const fakeFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const oversized = makeMockProxyPair();
    handleAiProxyRequest(
      oversized.req,
      oversized.res,
      vi.fn(),
      fakeFetch as unknown as typeof fetch,
    );
    const nineMb = Buffer.alloc(9 * 1024 * 1024, 0x61);
    oversized.reqEmitter.emit('data', nineMb);
    oversized.reqEmitter.emit('data', nineMb);
    await vi.waitFor(() => expect(oversized.state.resEnded).toBe(true));
    expect(oversized.res.statusCode).toBe(413);
    expect(fakeFetch).not.toHaveBeenCalled();

    // Decoded guard: base64 audio that would expand past the upstream limit.
    const decodedFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const bigClip = makeMockProxyPair({
      origin: 'http://127.0.0.1:5173',
      'sec-fetch-site': 'same-origin',
    });
    handleAiProxyRequest(
      bigClip.req,
      bigClip.res,
      vi.fn(),
      decodedFetch as unknown as typeof fetch,
    );
    const audio = Buffer.alloc(12 * 1024 * 1024 + 16, 0x00);
    bigClip.reqEmitter.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          targetUrl: 'http://127.0.0.1:8045/v1/audio/transcriptions',
          bodyBase64: audio.toString('base64'),
        }),
      ),
    );
    bigClip.reqEmitter.emit('end');
    await vi.waitFor(() => expect(bigClip.state.resEnded).toBe(true));
    expect(bigClip.res.statusCode).toBe(413);
    expect(decodedFetch).not.toHaveBeenCalled();
  });

  it('forwards a base64 audio body decoded to bytes once it fits the limit', async () => {
    const fakeFetch = vi.fn(async () => new Response(
      JSON.stringify({ text: 'ok' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

    const { reqEmitter, req, res, writtenChunks } = makeMockProxyPair({
      origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'same-origin',
    });
    handleAiProxyRequest(req, res, vi.fn(), fakeFetch);
    const audio = Buffer.from([1, 2, 3, 4, 5]);
    reqEmitter.emit('data', Buffer.from(JSON.stringify({
      targetUrl: 'http://127.0.0.1:8045/v1/audio/transcriptions',
      headers: { 'Content-Type': 'multipart/form-data; boundary=x', Authorization: 'Bearer mock' },
      bodyBase64: audio.toString('base64'),
    })));
    reqEmitter.emit('end');

    await vi.waitFor(() => expect(writtenChunks.join('')).toContain('"text":"ok"'));
    const [, init] = vi.mocked(fakeFetch).mock.calls[0]!;
    expect(new Uint8Array(init?.body as Uint8Array)).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
  });

  it('refuses an upstream answer that grows past the response cap', async () => {
    // A server that answers with a huge body must not be able to exhaust the
    // dev process, and the caller must see a clear failure rather than a
    // half-cut body that no longer parses.
    const huge = new Uint8Array(12 * 1024 * 1024 + 32);
    const fakeFetch = vi.fn(async () => new Response(huge, { status: 200 })) as unknown as typeof fetch;

    const { reqEmitter, req, res, state, writtenChunks } = makeMockProxyPair({
      origin: 'http://127.0.0.1:5173',
      'sec-fetch-site': 'same-origin',
    });
    handleAiProxyRequest(req, res, vi.fn(), fakeFetch);
    reqEmitter.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          targetUrl: 'http://127.0.0.1:8045/v1/audio/transcriptions',
          bodyBase64: Buffer.from([1, 2, 3]).toString('base64'),
        }),
      ),
    );
    reqEmitter.emit('end');

    await vi.waitFor(() => expect(state.resEnded).toBe(true));
    expect(res.statusCode).toBe(502);
    expect(writtenChunks.join('')).toContain('too large');
  });

  it('rejects non-http(s) schemes, embedded credentials, and cloud metadata/link-local hosts without calling fetch', async () => {
    const blockedSchemes = [
      'file:///etc/passwd',
      'ftp://example.com/v1',
      'gopher://127.0.0.1:6379/_INFO',
      'javascript:alert(1)',
      'https://user:secret@api.openai.com/v1/chat/completions',
    ];
    for (const url of blockedSchemes) {
      expect(validateAiProxyTargetUrl(url).ok, `Expected scheme/creds rejected: ${url}`).toBe(false);
      const fakeFetch = vi.fn();
      const { reqEmitter, req, res, state } = makeMockProxyPair();
      handleAiProxyRequest(req, res, vi.fn(), fakeFetch as unknown as typeof fetch);
      reqEmitter.emit('data', Buffer.from(JSON.stringify({ targetUrl: url })));
      reqEmitter.emit('end');
      await vi.waitFor(() => expect(state.resEnded).toBe(true));
      expect(res.statusCode).toBe(400);
      expect(fakeFetch).not.toHaveBeenCalled();
    }

    const blockedHosts = [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.170.2/v2/credentials',
      'http://0xa9fea9fe/latest/meta-data/',
      'http://2852039166/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:0:169.254.169.254]/latest/meta-data/',
      'http://[::169.254.169.254]/latest/meta-data/',
      'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
      'http://[64:ff9b:1::169.254.169.254]/latest/meta-data/',
      'http://[2002:a9fe:a9fe::1]/latest/meta-data/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[fec0::1]/v1',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.google.internal../computeMetadata/v1/',
      'http://sub.metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/computeMetadata/v1/',
      'http://foo.metadata.goog/computeMetadata/v1/',
      'http://foo.instance-data.ec2.internal/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://192.0.0.192/opc/v2/instance/',
      'http://[fe80::1]/v1',
      'http://0.0.0.0:8045/v1/chat/completions',
    ];
    for (const url of blockedHosts) {
      expect(validateAiProxyTargetUrl(url).ok, `Expected metadata host rejected: ${url}`).toBe(false);
      const fakeFetch = vi.fn();
      const { reqEmitter, req, res, state } = makeMockProxyPair();
      handleAiProxyRequest(req, res, vi.fn(), fakeFetch as unknown as typeof fetch);
      reqEmitter.emit('data', Buffer.from(JSON.stringify({ targetUrl: url })));
      reqEmitter.emit('end');
      await vi.waitFor(() => expect(state.resEnded).toBe(true));
      expect(res.statusCode).toBe(403);
      expect(fakeFetch).not.toHaveBeenCalled();
    }

    expect(validateAiProxyTargetUrl('http://127.0.0.1:8045/v1/chat/completions').ok).toBe(true);
    expect(validateAiProxyTargetUrl('http://[::1]:8045/v1/chat/completions').ok).toBe(true);
    expect(validateAiProxyTargetUrl('https://api.openai.com/v1/chat/completions').ok).toBe(true);

    expect(validateAiProxyTargetUrl('https://example.test/__file_summary').ok).toBe(false);
    expect(validateAiProxyTargetUrl('https://example.test/__ai_proxy').ok).toBe(false);
  });

  it('accepts only local requests from this origin or native clients', () => {
    const crossSiteCases: Array<Record<string, string>> = [
      { 'sec-fetch-site': 'cross-site', origin: 'http://127.0.0.1:5173' },
      { 'sec-fetch-site': 'same-site' },
      { origin: 'http://127.0.0.1:4173' },
      { origin: 'https://other.example' },
      { origin: 'null' },
      { 'x-keyleaf-proxy-hop': '1' },
    ];
    for (const reqHeaders of crossSiteCases) {
      const fakeFetch = vi.fn();
      const { req, res, state } = makeMockProxyPair(reqHeaders);
      handleAiProxyRequest(req, res, vi.fn(), fakeFetch as unknown as typeof fetch);
      expect(state.resEnded).toBe(true);
      expect(res.statusCode).toBe(403);
      expect(fakeFetch).not.toHaveBeenCalled();
    }
  });

  it('mounts /__ai_proxy in dev configureServer and gates configurePreviewServer behind E2E_ALLOW_LOCAL_AI_PROXY=1', () => {
    const devUse = vi.fn();
    const previewDisabledUse = vi.fn();
    const previewNonOneUse = vi.fn();
    const previewEnabledUse = vi.fn();

    const invokeHook = (hook: unknown, use: ReturnType<typeof vi.fn>) => {
      const fn =
        typeof hook === 'function'
          ? hook
          : (hook as { handler?: (...args: unknown[]) => void } | undefined)?.handler;
      fn?.({ middlewares: { use } });
    };

    const defaultPlugin = pcAiProxyPlugin({});
    invokeHook(defaultPlugin.configureServer, devUse);
    invokeHook(defaultPlugin.configurePreviewServer, previewDisabledUse);

    const nonOnePlugin = pcAiProxyPlugin({ E2E_ALLOW_LOCAL_AI_PROXY: 'true' });
    invokeHook(nonOnePlugin.configurePreviewServer, previewNonOneUse);

    const optInPlugin = pcAiProxyPlugin({ E2E_ALLOW_LOCAL_AI_PROXY: '1' });
    invokeHook(optInPlugin.configurePreviewServer, previewEnabledUse);

    expect(devUse).toHaveBeenCalledTimes(1);
    expect(previewDisabledUse).not.toHaveBeenCalled();
    expect(previewNonOneUse).not.toHaveBeenCalled();
    expect(previewEnabledUse).toHaveBeenCalledTimes(1);
  });
});

describe('2. pcAiPipeline — LaTeX-safe streaming verbatim extraction & prompt/CAS contracts', () => {
  it('extracts partial verbatim_heard safely across unclosed <think>, trailing escapes, and LaTeX commands', () => {
    expect(extractStreamingVerbatimHeard('<think>analyzing speech...')).toEqual({ text: '', complete: false });
    expect(extractStreamingVerbatimHeard('<think>done</think>```json\n{"verbatim_heard":"Ta xét \\')).toEqual({ text: 'Ta xét ', complete: false });
    expect(extractStreamingVerbatimHeard('{"verbatim_heard":"Ta xét \\th')).toEqual({ text: 'Ta xét ', complete: false });
    expect(extractStreamingVerbatimHeard('{"verbatim_heard":"Ký hiệu \\u01')).toEqual({ text: 'Ký hiệu ', complete: false });

    const midLatex = extractStreamingVerbatimHeard('{"verbatim_heard":"Độ phức tạp \\theta(n) và \\\\frac{n}{2}');
    expect(midLatex).toEqual({ text: 'Độ phức tạp \\theta(n) và \\frac{n}{2}', complete: false });

    const finishedVerbatim = extractStreamingVerbatimHeard(
      '{"verbatim_heard":"Độ phức tạp \\theta(n) và \\frac{n}{2}","no_lecture_content":fa',
    );
    expect(finishedVerbatim).toEqual({ text: 'Độ phức tạp \\theta(n) và \\frac{n}{2}', complete: true });
  });

  it('exposes ACOUSTIC_OVERLAP_MS=640, preserves mandatory prompt terms, and maps insert_after target_id fallback', () => {
    expect(ACOUSTIC_OVERLAP_MS).toBe(640);
    const ctx = buildLiveUserContext([], ['Câu trước ở biên'], 5560, 11_200);
    expect(ctx.userContext).toContain('ACOUSTIC_OVERLAP_MS: 640');

    const livePrompt = buildLiveSystemPrompt('AVL, Minh');
    expect(livePrompt).toContain('conversational');
    expect(livePrompt).not.toContain('non-lecture chatter');
    expect(livePrompt.toLowerCase()).toContain('action item');
    expect(livePrompt.toLowerCase()).toContain('decision');
    expect(livePrompt).toContain('640');

    const consolPrompt = buildConsolidationSystemPrompt('AVL');
    expect(consolPrompt.toLowerCase()).toContain('action item');
    expect(consolPrompt).toContain('transcript_window');

    const parsed = parseAiPatchJson(
      JSON.stringify({
        ops: [
          {
            op: 'insert_after',
            target_id: 'blk_anchor_1',
            type: 'callout',
            callout_kind: 'warning',
            content_md: 'Điều kiện biên `left <= right` tránh bỏ sót phần tử cuối.',
          },
        ],
      }),
    );
    expect(parsed.ops).toHaveLength(1);
    expect(parsed.ops[0]!.afterId).toBe('blk_anchor_1');
  });
});

describe('3. PcAiClient — progressive SSE streaming, split Vietnamese UTF-8 safety & C-SSE-1 isolation', () => {
  it('decodes multi-byte Vietnamese UTF-8 split mid-codepoint across SSE chunks, ignores reasoning_content, and fires onPartialVerbatim early', async () => {
    const sseEvents = [
      'data: {"choices":[{"delta":{"role":"assistant","content":"","reasoning_content":"Internal chain of thought that must be ignored"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"{\\"verbatim_heard\\":\\"Định lý hội tụ tuyệt đối của chuỗi số thực"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" với điều kiện biên nghiêm ngặt\\",\\"no_lecture_content\\":false,"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"\\"ops\\":[{\\"op\\":\\"append_block\\",\\"type\\":\\"paragraph\\",\\"content_md\\":\\"Nội dung\\"}]}"}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const fullBytes = new TextEncoder().encode(sseEvents);
    // Find 3-byte UTF-8 sequence for 'ệ' (0xE1 0xBB 0x87) in "tuyệt" and split right inside it!
    let splitIdx1 = -1;
    for (let i = 0; i < fullBytes.length - 2; i += 1) {
      if (fullBytes[i] === 0xe1 && fullBytes[i + 1] === 0xbb && fullBytes[i + 2] === 0x87) {
        splitIdx1 = i + 1; // Split between 0xE1 and 0xBB 0x87!
        break;
      }
    }
    expect(splitIdx1).toBeGreaterThan(0);

    // Also split right before the final ops event so we can assert onPartialVerbatim fired BEFORE stream completion!
    const opsMarkerIdx = sseEvents.indexOf('\\"ops\\"');
    const splitIdx2 = new TextEncoder().encode(sseEvents.slice(0, opsMarkerIdx)).length;

    let releaseFinalOpsChunk!: () => void;
    const finalOpsGate = new Promise<void>((r) => {
      releaseFinalOpsChunk = r;
    });

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(fullBytes.subarray(0, splitIdx1));
        controller.enqueue(fullBytes.subarray(splitIdx1, splitIdx2));
        await finalOpsGate;
        controller.enqueue(fullBytes.subarray(splitIdx2));
        controller.close();
      },
    });

    const fakeFetch = vi.fn(async () => {
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const partials: string[] = [];
    const client = new PcAiClient({ fetchImpl: fakeFetch });
    let settled = false;

    const pendingPromise = client
      .completeAudioChunk(
        TEST_SETTINGS,
        'sys',
        'ctx',
        encodePcm16Wav(new Float32Array(160), 16_000),
        (partialText) => partials.push(partialText),
      )
      .then((res) => {
        settled = true;
        return res;
      });

    // Wait for progressive verbatim callback BEFORE releasing the final ops chunk!
    await vi.waitFor(() => {
      expect(partials.some((p) => p.includes('nghiêm ngặt'))).toBe(true);
    });
    expect(settled).toBe(false);
    for (const p of partials) {
      expect(p).not.toContain('\uFFFD');
      expect(p).not.toContain('Internal chain of thought');
    }

    releaseFinalOpsChunk();
    const finalRes = await pendingPromise;
    expect(finalRes.rawContent).not.toContain('\uFFFD');
    expect(finalRes.rawContent).not.toContain('Internal chain of thought');
    const parsed = parseAiPatchJson(finalRes.rawContent);
    expect(parsed.verbatimHeard).toBe(
      'Định lý hội tụ tuyệt đối của chuỗi số thực với điều kiện biên nghiêm ngặt',
    );
    expect(parsed.ops).toHaveLength(1);
  });

  it('enforces C-SSE-1 proxy isolation on HTTP 401 and falls back cleanly on 400 + application/json responses', async () => {
    vi.stubGlobal('window', { location: { protocol: 'http:' } });

    const proxy401Fetch = vi.fn(async () => {
      return new Response('{"error":"unauthorized"}', {
        status: 401,
        headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
      });
    }) as unknown as typeof fetch;

    const client401 = new PcAiClient({ fetchImpl: proxy401Fetch });
    const sampleWav = encodePcm16Wav(new Float32Array(160), 16_000);
    await expect(
      client401.completeAudioChunk(TEST_SETTINGS, 'sys', 'ctx', sampleWav),
    ).rejects.toThrow('Invalid access key.');
    // MUST NOT retry direct targetUrl when proxy already responded with x-keyleaf-proxy: 1!
    expect(proxy401Fetch).toHaveBeenCalledTimes(1);

    // 400 stream unsupported -> retries with JSON and still invokes onPartialVerbatim once
    let calls = 0;
    const fallbackFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('{"error":"stream and response_format not supported"}', {
          status: 400, headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
        });
      }
      const content = JSON.stringify({
        verbatim_heard: 'Kết quả dự phòng JSON thành công.', no_lecture_content: false, ops: [],
      });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200, headers: { 'Content-Type': 'application/json', 'x-keyleaf-proxy': '1' },
      });
    }) as unknown as typeof fetch;

    const partials: string[] = [];
    const fallbackClient = new PcAiClient({ fetchImpl: fallbackFetch });
    const okRes = await fallbackClient.completeAudioChunk(
      TEST_SETTINGS, 'sys', 'ctx', sampleWav, (txt) => partials.push(txt),
    );
    expect(calls).toBe(2);
    expect(partials).toEqual(['Kết quả dự phòng JSON thành công.']);
    expect(parseAiPatchJson(okRes.rawContent).verbatimHeard).toBe(
      'Kết quả dự phòng JSON thành công.',
    );
  });
});

describe('4. FactCoverageLedger & pcLectureRefiner — Zero-Omission fact audit and recovery', () => {
  it('deduplicates 640ms overlap in FactCoverageLedger and flags omitted formulas, bounds, numbers, and owners', () => {
    const ledger = new FactCoverageLedger();
    ledger.recordSegment('lec_1', {
      startMs: 0,
      endMs: 6200,
      verbatimHeard:
        'Tìm kiếm nhị phân yêu cầu mảng sắp xếp với điều kiện lặp left <= right và không gian O(1).',
    });
    ledger.recordSegment('lec_1', {
      startMs: 5560,
      endMs: 12_000,
      verbatimHeard:
        'với điều kiện lặp left <= right và không gian O(1). Để tránh tràn số 2^31 - 1, Minh chốt hạn 17:00 với 100,000 mẫu.',
    });

    const draftBlocks: NoteBlock[] = [{
      id: 'd_1', lectureId: 'lec_1', sortKey: 'a0', type: 'bullet',
      contentMd: 'Tìm kiếm nhị phân áp dụng trên mảng đã sắp xếp với thời gian $O(\\log n)$.',
      codeLang: null, calloutKind: null, audioStartMs: 0, audioEndMs: 12_000,
      status: 'draft', supersededBy: null, revision: 1, updatedAt: 100,
    }];

    const cov = ledger.buildWindowCoverage('lec_1', draftBlocks, draftBlocks);
    expect(cov.transcriptWindow).toHaveLength(2);
    // Overlap phrase must be deduplicated from segment 2!
    expect(cov.transcriptWindow[1]!.verbatim_heard.startsWith('Để tránh tràn số')).toBe(true);

    const missedJoined = cov.potentiallyMissedFacts.join(' | ');
    expect(missedJoined).toContain('left <= right');
    expect(missedJoined).toContain('O(1)');
    expect(missedJoined).toContain('2^31 - 1');
    expect(missedJoined).toContain('Minh');
    expect(missedJoined).toMatch(/100[,.]?000/);
    expect(missedJoined).toContain('17:00');

    ledger.clearLecture('lec_1');
    expect(ledger.getSegments('lec_1')).toHaveLength(0);
  });
});

describe('5. BrowserLiveAdapter — 3-tier real-time caption priority & end-to-end consolidation recovery', () => {
  it('arbitrates Tier-0 onInterimSpeech vs Tier-1 onPartialVerbatim, blocks interim pollution, and recovers missed facts on polish', async () => {
    const store = new PcNotebookStore({ storage: makeMemoryStorage() });
    let capturedAudioCb: BrowserAudioSessionCallbacks | null = null;

    let triggerSsePartial!: (partial: string) => void;
    let finishChunkCall!: (rawContent: string) => void;

    const completeAudioChunk = vi.fn(
      (
        _settings: AppSettings,
        _sys: string,
        _ctx: string,
        _wav: Uint8Array,
        onPartialVerbatim?: (text: string) => void,
      ) =>
        new Promise<{ rawContent: string; latencyMs: number }>((resolve) => {
          triggerSsePartial = (partial) => onPartialVerbatim?.(partial);
          finishChunkCall = (rawContent) => resolve({ rawContent, latencyMs: 180 });
        }),
    );

    let capturedConsolidationJson = '';
    const consolidateDrafts = vi.fn(async (_s: AppSettings, _p: string, payloadJson: string) => {
      capturedConsolidationJson = payloadJson;
      const parsed = JSON.parse(payloadJson) as {
        draft_blocks: Array<{ id: string }>;
        transcript_window?: Array<{ verbatim_heard: string }>;
        potentially_missed_facts?: string[];
      };
      const anchorId = parsed.draft_blocks[0]!.id;
      return {
        rawContent: JSON.stringify({
          ops: [
            {
              op: 'update_block',
              target_id: anchorId,
              type: 'bullet',
              content_md:
                'Tìm kiếm nhị phân dùng `left <= right` với bộ nhớ phụ $O(1)$ để tránh tràn `2^31 - 1`.',
              target_status: 'stable',
            },
            {
              op: 'insert_after',
              target_id: anchorId,
              type: 'callout',
              callout_kind: 'note',
              content_md: 'Minh hoàn thành kiểm thử 100,000 phần tử trước 17:00.',
              target_status: 'stable',
            },
          ],
        }),
        latencyMs: 210,
      };
    });

    const adapter = new BrowserLiveAdapter({
      store,
      audioSessionFactory: (cb) => {
        capturedAudioCb = cb;
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts,
      },
    });

    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Session 1' } });
    await vi.waitFor(() => expect(capturedAudioCb).not.toBeNull());

    // Tier-0: Instant Web Speech interim preview updates LiveTranscript immediately (<300ms)
    capturedAudioCb!.onInterimSpeech?.('tìm kiếm nhị phân điều kiện');
    const liveTranscripts = () =>
      events.filter((e): e is Extract<KotlinToWebMessage, { type: 'LiveTranscript' }> => e.type === 'LiveTranscript');
    expect(liveTranscripts().at(-1)?.payload.text).toBe('tìm kiếm nhị phân điều kiện');
    expect(store.getBlocks(store.getActiveLectureId())).toHaveLength(0);

    // Speech chunk arrives -> SSE starts streaming Tier-1 partial verbatim
    capturedAudioCb!.onSpeechChunk({ wavBytes: new Uint8Array([1, 2, 3]), startMs: 0, endMs: 6000 });
    await vi.waitFor(() => expect(completeAudioChunk).toHaveBeenCalledTimes(1));

    triggerSsePartial('Tìm kiếm nhị phân cần left <= right');
    expect(liveTranscripts().at(-1)?.payload.text).toBe('Tìm kiếm nhị phân cần left <= right');

    // While Tier-1 SSE lock is active, noisy Tier-0 interim preview MUST NOT overwrite SSE caption!
    capturedAudioCb!.onInterimSpeech?.('nhị phân sai chính tả tạm thời');
    expect(liveTranscripts().at(-1)?.payload.text).toBe('Tìm kiếm nhị phân cần left <= right');

    // Complete chunk with sparse draft op (omitting left <= right, O(1), 2^31 - 1, Minh, 100,000, 17:00)
    finishChunkCall(
      JSON.stringify({
        verbatim_heard:
          'Tìm kiếm nhị phân cần left <= right, không gian O(1), tránh tràn 2^31 - 1; Minh kiểm thử 100,000 phần tử lúc 17:00.',
        no_lecture_content: false,
        ops: [{ op: 'append_block', type: 'bullet', content_md: 'Tìm kiếm nhị phân trên mảng.' }],
      }),
    );

    await vi.waitFor(() => {
      expect(store.getBlocks(store.getActiveLectureId())).toHaveLength(1);
    });

    const lectureId = store.getActiveLectureId()!;
    adapter.send({ type: 'StopLecture', payload: { lectureId } });
    await vi.waitFor(() => expect(consolidateDrafts).toHaveBeenCalledTimes(1));

    const sentPayload = JSON.parse(capturedConsolidationJson) as {
      transcript_window?: Array<{ verbatim_heard: string }>;
      potentially_missed_facts?: string[];
    };
    expect(sentPayload.transcript_window?.[0]?.verbatim_heard).toContain('left <= right');
    expect(sentPayload.potentially_missed_facts?.join(' ')).toContain('Minh');
    expect(sentPayload.potentially_missed_facts?.join(' ')).not.toContain('sai chính tả');

    const finalBlocks = store.getBlocks(lectureId).filter((b) => b.status !== 'retracted');
    expect(finalBlocks).toHaveLength(2);
    expect(finalBlocks[0]!.contentMd).toContain('left <= right');
    expect(finalBlocks[1]!.contentMd).toContain('Minh');
  });

  it('enforces ADR-001 import-direction seam gates and zero hidden localStorage/callback workarounds', () => {
    const srcRoot = path.resolve(HERE, '../..');

    const collectTsFiles = (dir: string, includeTests: boolean): string[] => {
      if (!fs.existsSync(dir)) return [];
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...collectTsFiles(full, includeTests));
        } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
          const isTest = entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.tsx');
          if (includeTests || !isTest) out.push(full);
        }
      }
      return out;
    };

    const extractSpecifiers = (code: string): string[] => {
      const specs: string[] = [];
      for (const m of code.matchAll(/(?:import|export)\s+(?:type\s+)?[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/g)) {
        if (m[1]) specs.push(m[1]);
      }
      for (const m of code.matchAll(/(?:^|;)\s*import\s+['"]([^'"]+)['"]/gm)) {
        if (m[1]) specs.push(m[1]);
      }
      for (const m of code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (m[1]) specs.push(m[1]);
      }
      for (const m of code.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (m[1]) specs.push(m[1]);
      }
      return specs;
    };

    expect(
      extractSpecifiers(
        [
          "import foo from './a';",
          "export { bar } from './b';",
          "import './c';",
          "const d = import('./d');",
          "const e = require('./e');",
        ].join('\n'),
      ),
    ).toEqual(['./a', './b', './c', './d', './e']);

    // Gate 1: Zero imports from living-editor/ or workspace-views/ inside src/bridge-client/ (all files)
    const bridgeFiles = collectTsFiles(path.join(srcRoot, 'bridge-client'), true);
    expect(bridgeFiles.length).toBeGreaterThan(0);
    for (const file of bridgeFiles) {
      const rel = path.relative(srcRoot, file).replaceAll('\\', '/');
      const specs = extractSpecifiers(fs.readFileSync(file, 'utf8'));
      for (const spec of specs) {
        expect(spec, `${rel} must not import from living-editor/ or workspace-views/`).not.toMatch(
          /(?:^|\/)(?:living-editor|workspace-views)(?:\/|$)/,
        );
      }
    }

    // Gate 2: Zero imports from bridge-client/live-browser/ inside src/workspace-views/ production files
    const workspaceFiles = collectTsFiles(path.join(srcRoot, 'workspace-views'), false);
    expect(workspaceFiles.length).toBeGreaterThan(0);
    for (const file of workspaceFiles) {
      const rel = path.relative(srcRoot, file).replaceAll('\\', '/');
      const specs = extractSpecifiers(fs.readFileSync(file, 'utf8'));
      for (const spec of specs) {
        expect(spec, `${rel} must not reach into bridge-client/live-browser/ internals`).not.toMatch(
          /bridge-client\/live-browser(?:\/|$)/,
        );
      }
    }

    // Gate 3: Neutral src/shared/ layer never imports from living-editor/, workspace-views/, or live-browser/
    const sharedFiles = collectTsFiles(path.join(srcRoot, 'shared'), false);
    expect(sharedFiles.length).toBeGreaterThan(0);
    for (const file of sharedFiles) {
      const rel = path.relative(srcRoot, file).replaceAll('\\', '/');
      const specs = extractSpecifiers(fs.readFileSync(file, 'utf8'));
      for (const spec of specs) {
        expect(spec, `${rel} must stay neutral`).not.toMatch(
          /(?:^|\/)(?:living-editor|workspace-views|live-browser)(?:\/|$)/,
        );
      }
    }

    // Gate 4: src/living-editor/ production files never import bridge-client/live-browser/ or workspace-views/
    const livingEditorFiles = collectTsFiles(path.join(srcRoot, 'living-editor'), false);
    expect(livingEditorFiles.length).toBeGreaterThan(0);
    for (const file of livingEditorFiles) {
      const rel = path.relative(srcRoot, file).replaceAll('\\', '/');
      const specs = extractSpecifiers(fs.readFileSync(file, 'utf8'));
      for (const spec of specs) {
        expect(
          spec,
          `${rel} must not import from bridge-client/live-browser/ or workspace-views/`,
        ).not.toMatch(/(?:^|\/)(?:bridge-client\/live-browser|live-browser|workspace-views)(?:\/|$)/);
      }
    }

    // Gate 5: src/ui-primitives/ production files stay pure (never import bridge-client/, living-editor/, or workspace-views/)
    const uiPrimitiveFiles = collectTsFiles(path.join(srcRoot, 'ui-primitives'), false);
    expect(uiPrimitiveFiles.length).toBeGreaterThan(0);
    for (const file of uiPrimitiveFiles) {
      const rel = path.relative(srcRoot, file).replaceAll('\\', '/');
      const specs = extractSpecifiers(fs.readFileSync(file, 'utf8'));
      for (const spec of specs) {
        expect(
          spec,
          `${rel} must not import from bridge-client/, living-editor/, or workspace-views/`,
        ).not.toMatch(/(?:^|\/)(?:bridge-client|living-editor|workspace-views)(?:\/|$)/);
      }
    }

    // Gate 6: Deepened synthesis & audio/media modules contain zero hidden localStorage reads,
    // zero dynamic import('./pcAudioEngine'), zero RefinerCallbacks bags, and acyclic pcAudioDsp
    const synthesisSrc = fs.readFileSync(path.resolve(HERE, './pcAiPipeline.ts'), 'utf8');
    const audioEngineSrc = fs.readFileSync(path.resolve(HERE, './pcAudioEngine.ts'), 'utf8');
    const audioDspSrc = fs.readFileSync(path.resolve(HERE, './pcAudioDsp.ts'), 'utf8');
    expect(synthesisSrc).not.toContain('localStorage');
    expect(audioEngineSrc).not.toContain('localStorage');
    expect(audioDspSrc).not.toContain('pcAudioEngine');
    for (const file of collectTsFiles(HERE, false)) {
      const src = fs.readFileSync(file, 'utf8');
      expect(src, `${path.basename(file)} must not use RefinerCallbacks`).not.toContain('RefinerCallbacks');
      expect(src, `${path.basename(file)} must not dynamically import pcAudioEngine`).not.toMatch(
        /import\(\s*['"]\.\/pcAudioEngine['"]\s*\)/,
      );
    }
  });

  it('exercises LiveNoteSynthesisEngine, Browser Audio decoding, and neutral noteFormatting cleanly across their deepened interfaces', async () => {
    // 1. LiveNoteSynthesisEngine processes chunks, consolidates, runs master review & rebuilds with explicit preferences (zero localStorage!)
    const seenLivePrompts: string[] = [];
    const seenMasterPrompts: string[] = [];
    const seenOverrides: Array<{ primary: string; fallback: string } | undefined> = [];

    let blocks: NoteBlock[] = [];
    let rev = 1;
    const commitOps = (ops: Parameters<typeof applySanitizedOpsToBlocks>[3]) => {
      const applied = applySanitizedOpsToBlocks('lec_deep', blocks, ++rev, ops);
      blocks = applied.blocks;
    };

    const synthesis = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async (_s, sysPrompt) => {
          seenLivePrompts.push(sysPrompt);
          return {
            rawContent: JSON.stringify({
              verbatim_heard: 'Thuật toán Dijkstra yêu cầu trọng số không âm w >= 0 với độ phức tạp O((V+E) log V).',
              no_lecture_content: false,
              ops: [
                { op: 'append_block', type: 'bullet', content_md: 'Dijkstra chạy trên đồ thị có trọng số.' },
              ],
            }),
            latencyMs: 20,
          };
        }),
        consolidateDrafts: vi.fn(async (_s, sysPrompt, payloadJson, modelOverride) => {
          seenMasterPrompts.push(sysPrompt);
          seenOverrides.push(modelOverride);
          const payload = JSON.parse(payloadJson) as {
            draft_blocks: Array<{ id: string }>;
            potentially_missed_facts?: string[];
          };
          expect(payload.potentially_missed_facts?.join(' ')).toContain('w >= 0');
          return {
            rawContent: JSON.stringify({
              ops: [
                {
                  op: 'update_block',
                  target_id: payload.draft_blocks[0]!.id,
                  type: 'bullet',
                  content_md: 'Dijkstra yêu cầu $w \\ge 0$ và có độ phức tạp $O((V+E)\\log V)$.',
                  target_status: 'stable',
                },
              ],
            }),
            latencyMs: 25,
          };
        }),
      },
    });

    const explicitPrefs = {
      summaryStyle: 'custom' as const,
      customSummaryPrompt: 'Tập trung điều kiện biên và độ phức tạp.',
      finalReviewDepth: 'thorough' as const,
      capturePace: 'balanced' as const,
    };

    const chunkResult = await synthesis.processAudioChunk({
      lectureId: 'lec_deep',
      glossaryHint: 'Dijkstra',
      settings: TEST_SETTINGS,
      preferences: explicitPrefs,
      getCurrentBlocks: () => blocks,
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 0,
      endMs: 5000,
    });
    expect(chunkResult.committed).toBe(true);
    expect(chunkResult.displayTranscript).toContain('Dijkstra');
    commitOps(chunkResult.ops);
    expect(seenLivePrompts[0]).toContain('Tập trung điều kiện biên và độ phức tạp.');

    const reviewed = await synthesis.runMasterReview({
      lectureId: 'lec_deep',
      lectureTitle: 'Shortest Paths',
      glossaryHint: 'Dijkstra',
      settings: TEST_SETTINGS,
      preferences: explicitPrefs,
      getCurrentBlocks: () => blocks,
      commitOps,
    });
    expect(reviewed).toBe(1);
    expect(seenMasterPrompts[0]).toContain('Tập trung điều kiện biên và độ phức tạp.');
    expect(seenOverrides[0]).toEqual({
      primary: 'gemini-4-hydrogen-high',
      fallback: 'gemini-4-hydrogen-medium',
    });
    expect(blocks[0]!.contentMd).toContain('w \\ge 0');

    // Also exercise rebuildFromSpeechChunks across the same deep synthesis interface
    const pendingUpdates: number[] = [];
    blocks = [];
    await synthesis.rebuildFromSpeechChunks({
      lectureId: 'lec_deep',
      lectureTitle: 'Shortest Paths',
      glossaryHint: 'Dijkstra',
      settings: TEST_SETTINGS,
      preferences: explicitPrefs,
      speechChunks: [
        { wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000), startMs: 0, endMs: 5000 },
      ],
      getCurrentBlocks: () => blocks,
      commitOps,
      onPendingChunksChange: (n) => pendingUpdates.push(n),
    });
    expect(pendingUpdates).toEqual([1, 1, 0]);
    expect(blocks.some((b) => b.contentMd.includes('w \\ge 0'))).toBe(true);

    // 2. Browser Audio & Media: decodeSavedAudioToSpeechChunks downsamples 48kHz stereo directly (no dynamic import)
    const stereo48k = new Float32Array(48_000 * 4);
    for (let i = 0; i < stereo48k.length; i += 1) {
      stereo48k[i] = Math.sin((2 * Math.PI * 260 * i) / 48_000) * 0.08;
    }
    class FakeDecodeAudioContext {
      decodeAudioData = vi.fn().mockResolvedValue({
        sampleRate: 48_000,
        numberOfChannels: 2,
        getChannelData: () => stereo48k,
      });
      close = vi.fn().mockResolvedValue(undefined);
    }
    vi.stubGlobal('window', { AudioContext: FakeDecodeAudioContext });
    const fakeBlob = { arrayBuffer: async () => new ArrayBuffer(16) } as unknown as Blob;
    const decoded = await decodeSavedAudioToSpeechChunks(fakeBlob);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.chunks.length).toBeGreaterThanOrEqual(1);
      expect(String.fromCharCode(...decoded.chunks[0]!.wavBytes.subarray(0, 4))).toBe('RIFF');
    }

    // 3. Neutral Document/Visual Formatting seam
    expect(extractVisualTitle('svg', '<svg><title>Graph Flow</title><circle cx="10" cy="10" r="5"/></svg>')).toBe('Graph Flow');
    expect(validateSvgVisualMarkup('<svg viewBox="0 0 100 100"><script>alert(1)</script></svg>').ok).toBe(false);
    expect(validateSvgVisualMarkup('<svg viewBox="0 0 100 100"><defs><circle cx="10" cy="10" r="5"/></defs></svg>').ok).toBe(false);
    expect(validateSvgVisualMarkup('<svg viewBox="0 0 100 100"><use href="https://evil.example/a.svg#x"/></svg>').ok).toBe(false);
    expect(validateSvgVisualMarkup('<svg viewBox="0 0 100 100"><rect x="0" y="0" width="50" height="50"/></svg>').ok).toBe(true);
    expect(validateChartVisualSpec('{"chartType":"bar","title":"Scores","labels":["A"],"series":[{"name":"S","values":[10]}]}').ok).toBe(true);
    expect(validateChartVisualSpec('{"chartType":"pie","labels":["A"],"series":[{"name":"S","values":[0,-1]}]}').ok).toBe(false);
    expect(validateChartVisualSpec('{broken json').ok).toBe(false);
    expect(parseFormattedAnswerSegments('## Title\n- ==[green]Key==').some((s) => s.kind === 'bullets')).toBe(true);
    expect(formatLectureMarkdown(undefined, blocks)).toContain('Dijkstra');
  });
});
