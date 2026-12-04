import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAiProxyRequest } from '../../../vite.config';
import type { AppSettings, KotlinToWebMessage, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import { PcAiClient } from './pcAiClient';
import {
  ACOUSTIC_OVERLAP_MS, buildConsolidationSystemPrompt, buildLiveSystemPrompt,
  buildLiveUserContext, extractStreamingVerbatimHeard, parseAiPatchJson,
} from './pcAiPipeline';
import type { BrowserAudioSessionCallbacks } from './pcAudioEngine';
import { FactCoverageLedger } from './pcCoverageLedger';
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

function makeMockProxyPair() {
  const reqEmitter = new EventEmitter();
  const req = Object.assign(reqEmitter, { url: '/__ai_proxy', method: 'POST' }) as unknown as IncomingMessage;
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
  return { reqEmitter, req, res, headers, writtenChunks, state };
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

    const { reqEmitter, req, res, headers, writtenChunks, state } = makeMockProxyPair();
    handleAiProxyRequest(req, res, vi.fn(), fakeFetch);
    reqEmitter.emit('data', Buffer.from(JSON.stringify({
      targetUrl: 'http://127.0.0.1:8045/v1/chat/completions',
      headers: { Accept: 'text/event-stream' }, body: '{"stream":true}',
    })));
    reqEmitter.emit('end');

    await vi.waitFor(() => expect(state.headersFlushed).toBe(true));
    expect(headers.get('x-voicenote-proxy')).toBe('1');
    expect(headers.get('cache-control')).toContain('no-cache');

    pushUpstreamChunk(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
    await vi.waitFor(() => expect(writtenChunks).toHaveLength(1));
    expect(writtenChunks[0]).toContain('"Hi"');
    expect(state.resEnded).toBe(false);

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

    const { reqEmitter, req, res, headers, writtenChunks } = makeMockProxyPair();
    handleAiProxyRequest(req, res, vi.fn(), fakeFetch);
    reqEmitter.emit('data', Buffer.from(JSON.stringify({ targetUrl: 'http://127.0.0.1:8045/v1/chat/completions' })));
    reqEmitter.emit('end');

    await vi.waitFor(() => expect(writtenChunks.join('')).toContain('"OK"'));
    expect(headers.get('x-voicenote-proxy')).toBe('1');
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
        new Uint8Array([1, 2, 3, 4]),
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
        headers: { 'Content-Type': 'application/json', 'x-voicenote-proxy': '1' },
      });
    }) as unknown as typeof fetch;

    const client401 = new PcAiClient({ fetchImpl: proxy401Fetch });
    await expect(
      client401.completeAudioChunk(TEST_SETTINGS, 'sys', 'ctx', new Uint8Array([1, 2])),
    ).rejects.toThrow('Invalid access key.');
    // MUST NOT retry direct targetUrl when proxy already responded with x-voicenote-proxy: 1!
    expect(proxy401Fetch).toHaveBeenCalledTimes(1);

    // 400 stream unsupported -> retries with JSON and still invokes onPartialVerbatim once
    let calls = 0;
    const fallbackFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('{"error":"stream and response_format not supported"}', {
          status: 400, headers: { 'Content-Type': 'application/json', 'x-voicenote-proxy': '1' },
        });
      }
      const content = JSON.stringify({
        verbatim_heard: 'Kết quả dự phòng JSON thành công.', no_lecture_content: false, ops: [],
      });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200, headers: { 'Content-Type': 'application/json', 'x-voicenote-proxy': '1' },
      });
    }) as unknown as typeof fetch;

    const partials: string[] = [];
    const fallbackClient = new PcAiClient({ fetchImpl: fallbackFetch });
    const okRes = await fallbackClient.completeAudioChunk(
      TEST_SETTINGS, 'sys', 'ctx', new Uint8Array([1, 2]), (txt) => partials.push(txt),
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

  it('keeps all owned modules strictly within their line ceilings (< 650 lines)', () => {
    const ceilings: Array<[string, number]> = [
      [path.resolve(HERE, '../../../vite.config.ts'), 160],
      [path.resolve(HERE, './pcAiClient.ts'), 480],
      [path.resolve(HERE, './pcAiPipeline.ts'), 640],
      [path.resolve(HERE, './pcCoverageLedger.ts'), 260],
      [path.resolve(HERE, './pcLectureRefiner.ts'), 380],
      [path.resolve(HERE, './browserLiveAdapter.ts'), 645],
      [path.resolve(HERE, './liveStreamCoverage.test.ts'), 500],
    ];
    for (const [filePath, maxLines] of ceilings) {
      const lineCount = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).length;
      expect(lineCount, `${path.basename(filePath)} exceeded ${maxLines} lines`).toBeLessThan(
        maxLines,
      );
    }
  });
});
