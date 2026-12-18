import { execFileSync, spawnSync } from 'node:child_process';
import { openAsBlob } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer, request, type Server } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FILE_SUMMARY_PATH,
  FILE_SUMMARY_STREAM,
  MAX_SUMMARY_FILE_BYTES,
  MAX_SUMMARY_PDF_BYTES,
  MAX_SUMMARY_VIDEO_BYTES,
  MAX_VISUAL_IMAGE_BYTES,
  VIDEO_AUDIO_DURATION_HEADER,
  VIDEO_AUDIO_IMPORT_PATH,
} from '../src/shared/fileSummary.ts';
import { createFileSummaryMiddleware, MAX_INLINE_SUMMARY_BYTES } from './fileSummary.ts';
import { MAX_EXTRACTED_VIDEO_AUDIO_BYTES, type VideoAudioTools } from './videoAudio.ts';

const summary = { overview: 'Sample lecture', points: ['First takeaway'] };
const PDF_HEADERS = { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'pdf' };
let server: Server | undefined;

function completedSummary(value = summary): Response {
  return Response.json({
    status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(value) }] }],
  });
}

const ffmpeg = process.env.KEYLEAF_FFMPEG_PATH ?? 'ffmpeg';
const ffprobe = process.env.KEYLEAF_FFPROBE_PATH ?? 'ffprobe';
const hasMediaTools = [ffmpeg, ffprobe].every((tool) =>
  spawnSync(tool, ['-version'], { stdio: 'ignore', timeout: 5_000 }).status === 0);

async function listen(fetchImpl: typeof fetch, tools: VideoAudioTools = { ffmpeg, ffprobe }, key = 'test-key'): Promise<string> {
  const middleware = createFileSummaryMiddleware(key, fetchImpl, tools);
  const localServer = createServer((req, res) => middleware(req, res, () => {
    res.writeHead(404).end();
  }));
  server = localServer;
  await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', resolve));
  const address = localServer.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address.');
  return 'http://127.0.0.1:' + address.port + FILE_SUMMARY_PATH;
}

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

describe('file summary middleware', () => {
  it('reuses the upload route for PDF vocabulary, page-specific formulas and image code', async () => {
    const code = { overview: 'if ready:\n    print("ready")\n', points: ['python'] };
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => completedSummary(code));
    const url = await listen(upstream);
    const send = (headers: Record<string, string>) => fetch(url, { method: 'POST', headers, body: 'source' });

    expect((await send({ ...PDF_HEADERS, 'X-Keyleaf-Visual-Task': 'formula' })).status).toBe(400);
    expect((await send({ ...PDF_HEADERS, 'X-Keyleaf-Visual-Task': 'unknown' })).status).toBe(400);
    expect((await send({ ...PDF_HEADERS, 'X-Keyleaf-Visual-Task': 'code', 'X-Keyleaf-Slide-Page': '1001' })).status).toBe(400);
    expect((await send({ ...PDF_HEADERS, 'X-Keyleaf-File-Extension': 'png' })).status).toBe(415);
    expect((await send({ ...PDF_HEADERS, 'X-Keyleaf-File-Extension': 'png', 'X-Keyleaf-Visual-Task': 'vocabulary' })).status).toBe(415);
    expect(upstream).not.toHaveBeenCalled();

    const image = await send({ ...PDF_HEADERS, 'X-Keyleaf-File-Extension': 'png', 'X-Keyleaf-Visual-Task': 'code' });
    expect(image.status).toBe(200);
    expect(await image.json()).toEqual({ ...code, overview: code.overview.trimEnd() });
    const imageInput = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body)).input;
    expect(imageInput[0].text).toContain('preserving line breaks and indentation');
    expect(imageInput[1]).toMatchObject({ type: 'image', mime_type: 'image/png' });

    const slide = await send({ ...PDF_HEADERS, 'X-Keyleaf-Visual-Task': 'formula', 'X-Keyleaf-Slide-Page': '2' });
    expect(slide.status).toBe(200);
    const slideInput = JSON.parse(String(upstream.mock.calls[1]?.[1]?.body)).input;
    expect(slideInput[0].text).toContain('Use only PDF page 2');
    expect(slideInput[1]).toMatchObject({ type: 'document', mime_type: 'application/pdf' });

    const vocabulary = await send({ ...PDF_HEADERS, 'X-Keyleaf-Visual-Task': 'vocabulary' });
    expect(vocabulary.status).toBe(200);
    const vocabularyInput = JSON.parse(String(upstream.mock.calls[2]?.[1]?.body)).input;
    expect(vocabularyInput[0].text).toContain('Preserve Vietnamese accents and English spellings');
  });

  it('rejects an image beyond its own limit before contacting Gemini', async () => {
    const upstream = vi.fn<typeof fetch>();
    const url = await listen(upstream);
    const response = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const upload = request(url, {
        method: 'POST',
        headers: { ...PDF_HEADERS, 'X-Keyleaf-File-Extension': 'png', 'X-Keyleaf-Visual-Task': 'code',
          'Content-Length': MAX_VISUAL_IMAGE_BYTES + 1 },
      }, (reply) => {
        let body = '';
        reply.setEncoding('utf8');
        reply.on('data', (chunk: string) => { body += chunk; });
        reply.on('end', () => resolve({ status: reply.statusCode, body }));
      });
      upload.once('error', reject);
      upload.flushHeaders();
    });
    expect(response.status).toBe(413);
    expect(JSON.parse(response.body)).toEqual({ error: 'Choose an image that is 8 MB or smaller.' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(['vocabulary', 'summary'] as const)('streams large PDFs for %s', { timeout: 15_000 }, async (task) => {
    const uri = 'https://generativelanguage.googleapis.com/v1beta/files/slide-deck';
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, {
        headers: { 'X-Goog-Upload-URL': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=slides&upload_protocol=resumable' },
      }))
      .mockResolvedValueOnce(Response.json({ file: { name: 'files/slide-deck', state: 'ACTIVE' } }))
      .mockResolvedValueOnce(completedSummary())
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }));
    const url = await listen(upstream);
    const body = Buffer.alloc(MAX_INLINE_SUMMARY_BYTES + 1);
    const send = () => fetch(url, {
      method: 'POST',
      headers: task === 'vocabulary' ? { ...PDF_HEADERS, 'X-Keyleaf-Visual-Task': task } : PDF_HEADERS,
      body,
    });
    const result = await send();
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(summary);
    const [start, , generate, remove] = upstream.mock.calls;
    expect(JSON.parse(String(start?.[1]?.body))).toEqual({ file: { display_name: 'Keyleaf PDF' } });
    expect(JSON.parse(String(generate?.[1]?.body)).input[1]).toEqual({ type: 'document', mime_type: 'application/pdf', uri });
    expect(remove?.[1]?.method).toBe('DELETE');
    const failed = await send();
    expect(failed.status).toBe(422);
    expect(await failed.json()).toEqual({ error: 'Gemini could not read this PDF. Try another copy.' });
  });

  it('streams chunked PDFs with no declared size through the Files API', async () => {
    const uri = 'https://generativelanguage.googleapis.com/v1beta/files/chunked-pdf';
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, {
        headers: { 'X-Goog-Upload-URL': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=chunked&upload_protocol=resumable' },
      }))
      .mockResolvedValueOnce(Response.json({ file: { name: 'files/chunked-pdf', state: 'ACTIVE' } }))
      .mockResolvedValueOnce(completedSummary())
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const url = await listen(upstream);
    const response = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const req = request(url, { method: 'POST', headers: { ...PDF_HEADERS, 'Transfer-Encoding': 'chunked' } }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += String(chunk); });
        res.on('end', () => resolve({ status: res.statusCode, body }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.write('PDF ');
      req.end('test');
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual(summary);
    expect(JSON.parse(String(upstream.mock.calls[2]?.[1]?.body)).input[1])
      .toEqual({ type: 'document', mime_type: 'application/pdf', uri });
    expect(upstream.mock.calls[3]?.[1]?.method).toBe('DELETE');
  });

  it('rejects a third active summary and accepts files again when work finishes', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => {
      await pending;
      return completedSummary();
    });
    const url = await listen(upstream);
    const first = fetch(url, { method: 'POST', headers: PDF_HEADERS, body: 'one' });
    const second = fetch(url, { method: 'POST', headers: PDF_HEADERS, body: 'two' });
    try {
      await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(2), { timeout: 3000 });
      const busy = await fetch(url, { method: 'POST', headers: PDF_HEADERS, body: 'three' });
      expect(busy.status).toBe(429);
      expect(await busy.json()).toEqual({ error: 'Other files are still being summarized. Try again shortly.' });
    } finally {
      release();
      for (const result of await Promise.all([first, second])) await result.text();
    }
    expect((await fetch(url, { method: 'POST', headers: PDF_HEADERS, body: 'four' })).status).toBe(200);
  });

  it('enforces the file size limit on a chunked request without Content-Length', async () => {
    const upstream = vi.fn<typeof fetch>();
    const url = await listen(upstream);
    const code = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, { method: 'POST', headers: { ...PDF_HEADERS, 'Transfer-Encoding': 'chunked' } },
        (res) => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
      req.once('error', reject);
      req.end(Buffer.alloc(MAX_SUMMARY_PDF_BYTES + 1));
    });
    expect(code).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(['chunked', 'declared'])('returns 413 and closes a %s upload without waiting for the rest of the body', async (framing) => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => completedSummary());
    const url = await listen(upstream);
    const address = new URL(url);
    const deadline = AbortSignal.timeout(4_000);
    const socket = createConnection({ host: address.hostname, port: Number(address.port) });
    try {
      await once(socket, 'connect', { signal: deadline });
      const closed = once(socket, 'close', { signal: deadline });
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      const size = MAX_SUMMARY_PDF_BYTES + 1;
      socket.write([
        'POST ' + address.pathname + ' HTTP/1.1',
        'Host: ' + address.host,
        framing === 'chunked' ? 'Transfer-Encoding: chunked' : 'Content-Length: ' + size,
        'Connection: keep-alive',
        ...Object.entries(PDF_HEADERS).map(([name, value]) => name + ': ' + value),
        '', '',
      ].join('\r\n'));
      if (framing === 'chunked') {
        socket.write(size.toString(16) + '\r\n');
        socket.write(Buffer.alloc(size));
      }
      await closed;
      const response = Buffer.concat(chunks).toString('utf8');
      expect(response).toMatch(/^HTTP\/1\.1 413 /);
      expect(response).toMatch(/\r\nConnection: close\r\n/i);
      expect(response).toContain('error');
      expect(upstream).not.toHaveBeenCalled();

      const next = await fetch(url, { method: 'POST', headers: PDF_HEADERS, body: 'another PDF' });
      expect(next.status).toBe(200);
      expect(await next.json()).toEqual(summary);
    } finally {
      socket.destroy();
    }
  });

  it('cancels the provider request on disconnect and releases the active slot', async () => {
    let captured: AbortSignal | null = null;
    const upstream = vi.fn<typeof fetch>()
      .mockImplementationOnce(async (_, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error('Expected signal');
        captured = signal;
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        throw new Error('Should have aborted');
      })
      .mockImplementation(async () => completedSummary());
    const url = await listen(upstream);
    const controller = new AbortController();
    const disconnected = fetch(url, {
      method: 'POST', headers: PDF_HEADERS, body: 'interrupted', signal: controller.signal,
    }).catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(captured).not.toBeNull(), { timeout: 3000 });
    } finally {
      controller.abort();
      await disconnected;
    }
    await vi.waitFor(() => expect(captured?.aborted).toBe(true), { timeout: 3000 });
    const results = await Promise.all(['first retry', 'second retry'].map((body) =>
      fetch(url, { method: 'POST', headers: PDF_HEADERS, body }).then(async (reply) => {
        await reply.text();
        return reply.status;
      })));
    expect(results).toEqual([200, 200]);
  });

  it('returns 504 when the summary deadline expires', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => milliseconds === 180_000
      ? AbortSignal.abort(new DOMException('Deadline expired', 'TimeoutError'))
      : timeout(milliseconds));
    try {
      const upstream = vi.fn<typeof fetch>();
      const url = await listen(upstream);
      const result = await fetch(url, { method: 'POST', headers: PDF_HEADERS, body: 'sample' });
      expect(result.status).toBe(504);
      expect(await result.json()).toEqual({ error: 'This file took too long to process. Try a shorter file.' });
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([401, 403])('maps provider access failure %i to a settings error', async (status) => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status }));
    const url = await listen(upstream);
    const response = await fetch(url, { method: 'POST', headers: PDF_HEADERS, body: 'sample' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Gemini access was denied. Check your local server settings.' });
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('returns 422 if successful provider responses contain no readable summary', async () => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => completedSummary({ overview: ' ', points: [] }));
    const url = await listen(upstream);
    const response = await fetch(url, { method: 'POST', headers: PDF_HEADERS, body: 'sample' });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: 'No readable content was found to summarize.' });
  });

  it.each([
    ['doc', 'document', 'application/msword'],
    ['docx', 'document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['pdf', 'document', 'application/pdf'],
    ['wav', 'audio', 'audio/wav'],
    ['mp3', 'audio', 'audio/mp3'],
    ['m4a', 'audio', 'audio/m4a'],
    ['aac', 'audio', 'audio/aac'],
    ['ogg', 'audio', 'audio/ogg'],
    ['opus', 'audio', 'audio/opus'],
    ['flac', 'audio', 'audio/flac'],
    ['aiff', 'audio', 'audio/aiff'],
    ['webm', 'audio', 'audio/webm'],
  ])('sends %s to Gemini as %s and returns only the summary', async (extension, type, mime) => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      status: 'completed',
      steps: [
        { type: 'thought', content: [{ type: 'text', text: 'Private thought' }] },
        { type: 'model_output', content: [{ type: 'text', text: JSON.stringify(summary) }] },
      ],
    }));
    const url = await listen(upstream);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': extension,
        'X-Keyleaf-File-Kind': type,
      },
      body: Uint8Array.from([1, 2, 3]),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(summary);
    const [target, request] = upstream.mock.calls[0]!;
    expect(target).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(new Headers(request?.headers).get('x-goog-api-key')).toBe('test-key');
    expect(request?.redirect).toBe('error');
    expect(JSON.parse(String(request?.body))).toMatchObject({
      model: 'gemini-flash-lite-latest',
      store: false,
      input: [expect.objectContaining({ type: 'text' }), { type, mime_type: mime, data: 'AQID' }],
    });
  });

  it('switches models when Gemini returns a rate limit and skips that model until allowed', async () => {
    const completed = () => Response.json({
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(summary) }] }],
    });
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: 'quota exhausted' } }, {
        status: 429, headers: { 'Retry-After': '3600' },
      }))
      .mockImplementation(async () => completed());
    const url = await listen(upstream);
    for (const extension of ['pdf', 'docx']) {
      const result = await fetch(url, {
        method: 'POST',
        headers: {
          Accept: FILE_SUMMARY_STREAM,
          'Content-Type': 'application/octet-stream',
          'X-Keyleaf-File-Extension': extension,
        },
        body: 'sample',
      });
      const events = (await result.text()).trim().split('\n').map((line) => JSON.parse(line));
      expect(events).toEqual([
        { type: 'progress', progress: { stage: 'summarizing' } },
        { type: 'progress', progress: { stage: 'switchingModel' } },
        { type: 'result', summary },
      ]);
    }
    const requests = upstream.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(requests.map(({ model }) => model)).toEqual(['gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-flash-latest']);
    expect(requests[0].input).toEqual(requests[1].input);
  });

  it('distinguishes all models reaching quota from an unreadable file', async () => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => new Response('private provider details', {
      status: 429, headers: { 'Retry-After': '1800' },
    }));
    const url = await listen(upstream);
    for (const extension of ['pdf', 'mp3']) {
      const result = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': extension },
        body: 'sample',
      });
      expect(result.status).toBe(429);
      expect(await result.json()).toEqual({
        error: expect.stringMatching(/^Gemini has reached its usage limit for file summaries\. Try again in about 30 min\.$/),
      });
    }
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('preserves 429 quota guidance when primary hits rate limit and fallback model returns 404', async () => {
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '1800' } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const url = await listen(upstream);
    const result = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'pdf' },
      body: 'sample',
    });
    expect(result.status).toBe(429);
    expect(await result.json()).toEqual({
      error: expect.stringMatching(/^Gemini has reached its usage limit for file summaries\. Try again in about 30 min\.$/),
    });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('does not retry an upstream rejection of the file itself', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 400 }));
    const url = await listen(upstream);
    const result = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'pdf' },
      body: 'bad file',
    });
    expect(result.status).toBe(422);
    expect(await result.json()).toEqual({ error: 'Gemini could not read this file. Try another copy or format.' });
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('streams a summarizing phase before Gemini finishes, followed by the validated result', async () => {
    let respond!: (response: Response) => void;
    const upstream = vi.fn<typeof fetch>().mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
    const url = await listen(upstream);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: FILE_SUMMARY_STREAM,
        'Content-Type': 'application/octet-stream',
        'X-Keyleaf-File-Extension': 'pdf',
      },
      body: 'sample',
    });
    expect(response.headers.get('content-type')).toContain(FILE_SUMMARY_STREAM);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(first.value)))
      .toEqual({ type: 'progress', progress: { stage: 'summarizing' } });
    respond(Response.json({
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(summary) }] }],
    }));
    const chunks: Uint8Array[] = [];
    for (let part = await reader.read(); !part.done; part = await reader.read()) chunks.push(part.value);
    expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({ type: 'result', summary });
  });

  it('rejects oversized PDF, Word, audio, and video files from their declared sizes', async () => {
    const upstream = vi.fn<typeof fetch>();
    const url = await listen(upstream);
    for (const [extension, limit] of [
      ['pdf', MAX_SUMMARY_PDF_BYTES], ['docx', MAX_SUMMARY_FILE_BYTES],
      ['mp3', MAX_SUMMARY_FILE_BYTES], ['mp4', MAX_SUMMARY_VIDEO_BYTES],
    ] as const) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(url, {
          method: 'POST',
          headers: {
            Connection: 'close',
            'Content-Length': limit + 1,
            'Content-Type': 'application/octet-stream',
            'X-Keyleaf-File-Extension': extension,
          },
        }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject);
        req.end();
      });
      expect(status).toBe(413);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ['docx', 'document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['mp3', 'audio', 'audio/mp3'],
  ])('uploads a large %s file without base64 and deletes it after summarizing', { timeout: 30_000 }, async (extension, type, mimeType) => {
    const dir = await mkdtemp(join(tmpdir(), 'keyleaf-large-file-test-'));
    try {
      const input = join(dir, 'sample.' + extension);
      const source = await open(input, 'w');
      const size = MAX_INLINE_SUMMARY_BYTES + 1;
      try {
        await source.truncate(size);
      } finally {
        await source.close();
      }
      const resource = 'https://generativelanguage.googleapis.com/v1beta/files/keyleaf-test';
      const upstream = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, {
          headers: { 'X-Goog-Upload-URL': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=test-123&upload_protocol=resumable' },
        }))
        .mockResolvedValueOnce(Response.json({ file: { name: 'files/keyleaf-test', state: 'PROCESSING', uri: 'https://example.com/ignored' } }))
        .mockResolvedValueOnce(Response.json({ state: 'ACTIVE' }))
        .mockResolvedValueOnce(Response.json({
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(summary) }] }],
        }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const url = await listen(upstream);
      const result = await fetch(url, {
        method: 'POST',
        headers: {
          Origin: new URL(url).origin,
          Accept: FILE_SUMMARY_STREAM,
          'Content-Type': 'application/octet-stream',
          'X-Keyleaf-File-Extension': extension,
        },
        body: await openAsBlob(input),
      });
      const events = (await result.text()).trim().split('\n').map((line) => JSON.parse(line));
      expect(events.map((event) => event.progress?.stage ?? event.type))
        .toEqual(['preparing', 'summarizing', 'result']);
      expect(events.at(-1)).toEqual({ type: 'result', summary });
      expect(upstream).toHaveBeenCalledTimes(5);
      const [start, upload, poll, generate, remove] = upstream.mock.calls;
      expect(start?.[0]).toBe('https://generativelanguage.googleapis.com/upload/v1beta/files');
      expect(new Headers(start?.[1]?.headers).get('x-goog-upload-header-content-length')).toBe(String(size));
      expect(new Headers(start?.[1]?.headers).get('x-goog-upload-header-content-type')).toBe(mimeType);
      expect(String(upload?.[0])).toBe('https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=test-123&upload_protocol=resumable');
      expect(upload?.[1]?.body).toBeInstanceOf(Blob);
      expect((upload?.[1]?.body as Blob).size).toBe(size);
      expect(new Headers(upload?.[1]?.headers).has('x-goog-api-key')).toBe(false);
      expect(poll?.[0]).toBe(resource);
      const request = JSON.parse(String(generate?.[1]?.body));
      expect(request.input[1]).toEqual({
        type, mime_type: mimeType,
        uri: resource,
      });
      expect(remove?.[0]).toBe(resource);
      expect(remove?.[1]?.method).toBe('DELETE');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it('sends audio at the inline cutoff without exceeding the Gemini request budget', { timeout: 15_000 }, async () => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => completedSummary());
    const url = await listen(upstream);
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...PDF_HEADERS, 'X-Keyleaf-File-Extension': 'mp3' },
      body: Buffer.alloc(MAX_INLINE_SUMMARY_BYTES),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(summary);
    expect(upstream).toHaveBeenCalledTimes(1);
    const body = String(upstream.mock.calls[0]?.[1]?.body);
    expect(Buffer.byteLength(body)).toBeLessThan(20_000_000);
    const { input: [, audio] } = JSON.parse(body);
    expect(audio).toMatchObject({ type: 'audio', mime_type: 'audio/mp3' });
    expect(Buffer.byteLength(audio.data, 'base64')).toBe(MAX_INLINE_SUMMARY_BYTES);
  });

  it('reports missing FFmpeg tools without sending the original video to Gemini', async () => {
    const upstream = vi.fn<typeof fetch>();
    const url = await listen(upstream, { ffprobe: join(tmpdir(), 'keyleaf-nonexistent-ffprobe') });
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'mp4' },
      body: 'video',
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: expect.stringContaining('FFmpeg and FFprobe') });
    expect(upstream).not.toHaveBeenCalled();
  });

  it.skipIf(!hasMediaTools)('extracts only MP3 audio from a video bigger than 50 MB', { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keyleaf-video-test-'));
    try {
      const input = join(dir, 'video.mp4');
      execFileSync(ffmpeg, [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=4',
        '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', input,
      ]);
      const padded = await open(input, 'r+');
      try {
        const { size } = await padded.stat();
        const box = Buffer.alloc(8);
        box.writeUInt32BE(MAX_EXTRACTED_VIDEO_AUDIO_BYTES);
        box.write('free', 4);
        await padded.write(box, 0, box.length, size);
        await padded.truncate(size + MAX_EXTRACTED_VIDEO_AUDIO_BYTES);
      } finally {
        await padded.close();
      }
      const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(summary) }] }],
      }));
      const url = await listen(upstream);
      const response = await fetch(url, {
        method: 'POST',
        headers: { Accept: FILE_SUMMARY_STREAM, 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'mp4' },
        body: await openAsBlob(input),
      });
      expect(response.status).toBe(200);
      const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
      expect(events[0]).toEqual({ type: 'progress', progress: { stage: 'extracting', percent: null } });
      expect(events).toContainEqual({ type: 'progress', progress: { stage: 'extracting', percent: 100 } });
      expect(events.slice(-2)).toEqual([
        { type: 'progress', progress: { stage: 'summarizing' } }, { type: 'result', summary },
      ]);
      expect(upstream).toHaveBeenCalledTimes(1);
      const { input: [, sentAudio] } = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body));
      expect(sentAudio).toMatchObject({ type: 'audio', mime_type: 'audio/mp3' });
      const audio = Buffer.from(sentAudio.data, 'base64');
      expect(audio.byteLength).toBeLessThan(20_000);
      const output = join(dir, 'sent.mp3');
      await writeFile(output, audio);
      const { streams } = JSON.parse(execFileSync(ffprobe, [
        '-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', output,
      ], { encoding: 'utf8' }));
      expect(streams).toEqual([{ codec_name: 'mp3', codec_type: 'audio' }]);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it.skipIf(!hasMediaTools)('uploads extracted MP3 above the inline cutoff and removes the Gemini file', { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keyleaf-long-video-test-'));
    try {
      const input = join(dir, 'lecture.mp4');
      execFileSync(ffmpeg, [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=1',
        '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '3000',
        '-c:v', 'mpeg4', '-c:a', 'aac', input,
      ]);
      const uri = 'https://generativelanguage.googleapis.com/v1beta/files/lecture-audio';
      const upstream = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, {
          headers: { 'X-Goog-Upload-URL': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=audio&upload_protocol=resumable' },
        }))
        .mockImplementationOnce(async (_, init) => {
          const audio = init?.body as Blob;
          expect(audio).toBeInstanceOf(Blob);
          expect(audio.size).toBeGreaterThan(MAX_INLINE_SUMMARY_BYTES);
          expect(audio.size).toBeLessThanOrEqual(MAX_EXTRACTED_VIDEO_AUDIO_BYTES);
          expect(new Headers(init?.headers).get('content-type')).toBe('audio/mp3');
          expect(Buffer.from(await audio.slice(0, 3).arrayBuffer()).toString()).toBe('ID3');
          return Response.json({ file: { name: 'files/lecture-audio', state: 'ACTIVE' } });
        })
        .mockResolvedValueOnce(completedSummary())
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const url = await listen(upstream);
      const response = await fetch(url, {
        method: 'POST',
        headers: { ...PDF_HEADERS, Accept: FILE_SUMMARY_STREAM, 'X-Keyleaf-File-Extension': 'mp4' },
        body: await openAsBlob(input),
      });
      expect(response.status).toBe(200);
      const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
      expect(events.slice(-4)).toEqual([
        { type: 'progress', progress: { stage: 'extracting', percent: 100 } },
        { type: 'progress', progress: { stage: 'preparing' } },
        { type: 'progress', progress: { stage: 'summarizing' } },
        { type: 'result', summary },
      ]);
      expect(upstream).toHaveBeenCalledTimes(4);
      const [start, , generate, remove] = upstream.mock.calls;
      expect(new Headers(start?.[1]?.headers).get('x-goog-upload-header-content-type')).toBe('audio/mp3');
      expect(JSON.parse(String(generate?.[1]?.body)).input[1]).toEqual({ type: 'audio', mime_type: 'audio/mp3', uri });
      expect(remove?.[0]).toBe(uri);
      expect(remove?.[1]?.method).toBe('DELETE');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it.skipIf(!hasMediaTools)('returns playable audio for Home import without a Gemini key', { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keyleaf-import-video-'));
    try {
      const input = join(dir, 'lecture.mp4');
      execFileSync(ffmpeg, [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=4',
        '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', input,
      ]);
      const upstream = vi.fn<typeof fetch>();
      const url = new URL(VIDEO_AUDIO_IMPORT_PATH, await listen(upstream, undefined, ''));
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'mp4' },
        body: await openAsBlob(input),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('audio/mpeg');
      expect(Number(response.headers.get(VIDEO_AUDIO_DURATION_HEADER))).toBeGreaterThan(900);
      const output = join(dir, 'lecture.mp3');
      await writeFile(output, Buffer.from(await response.arrayBuffer()));
      const { streams } = JSON.parse(execFileSync(ffprobe, [
        '-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', output,
      ], { encoding: 'utf8' }));
      expect(streams).toEqual([{ codec_name: 'mp3', codec_type: 'audio' }]);
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it.skipIf(!hasMediaTools)('rejects a real video with no audio track', { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keyleaf-silent-video-'));
    try {
      const input = join(dir, 'silent.mp4');
      execFileSync(ffmpeg, [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=4', '-t', '1', '-c:v', 'mpeg4', input,
      ]);
      const upstream = vi.fn<typeof fetch>();
      const url = await listen(upstream);
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'mp4' },
        body: await openAsBlob(input),
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: 'This video does not have an audio track.' });
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it('rejects unsupported, empty, and cross-origin uploads before calling Gemini', async () => {
    const upstream = vi.fn<typeof fetch>();
    const url = await listen(upstream);
    const post = (extension: string, body: string, headers?: Record<string, string>) =>
      fetch(url, {
        method: 'POST', body, headers: {
          'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': extension, ...headers,
        },
      });
    expect((await post('exe', 'bytes')).status).toBe(415);
    expect((await post('pdf', '')).status).toBe(400);
    expect((await post('pdf', 'bytes', { Origin: 'http://127.0.0.1:1' })).status).toBe(403);
    const sameOrigin = new URL(url).origin;
    expect((await post('pdf', 'bytes', { Origin: sameOrigin + '/page' })).status).toBe(403);
    expect((await post('pdf', 'bytes', { Origin: sameOrigin.replace('http:', 'https:') })).status).toBe(403);
    expect((await post('pdf', 'bytes', { 'Sec-Fetch-Site': 'same-site' })).status).toBe(403);
    expect((await post('pdf', 'bytes', { Origin: 'null' })).status).toBe(403);
    expect((await post('pdf', 'bytes', { 'X-Keyleaf-Proxy-Hop': '1' })).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([502, 503, 'network'] as const)('retries once when Gemini temporarily fails (%s)', async (failure) => {
    const upstream = vi.fn<typeof fetch>();
    if (failure === 'network') upstream.mockRejectedValueOnce(new TypeError('fetch failed'));
    else upstream.mockResolvedValueOnce(new Response(null, { status: failure }));
    upstream.mockResolvedValueOnce(Response.json({
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(summary) }] }],
    }));
    const url = await listen(upstream);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'pdf' },
      body: 'sample',
    });
    expect(await response.json()).toEqual(summary);
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});
