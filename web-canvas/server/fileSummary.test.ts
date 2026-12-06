import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FILE_SUMMARY_PATH } from '../src/shared/fileSummary.ts';
import { createFileSummaryMiddleware } from './fileSummary.ts';

const summary = { overview: 'Sample lecture', points: ['First takeaway'] };
let server: Server | undefined;

async function listen(fetchImpl: typeof fetch, key: string | undefined = 'test-key'): Promise<string> {
  const middleware = createFileSummaryMiddleware(key, fetchImpl);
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
  it.each([
    ['doc', 'document', 'application/msword'],
    ['docx', 'document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['pdf', 'document', 'application/pdf'],
    ['wav', 'audio', 'audio/wav'],
    ['mp4', 'video', 'video/mp4'],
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
      headers: { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': extension },
      body: Uint8Array.from([1, 2, 3]),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(summary);
    const [target, request] = upstream.mock.calls[0]!;
    expect(target).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(new Headers(request?.headers).get('x-goog-api-key')).toBe('test-key');
    expect(request?.redirect).toBe('error');
    expect(JSON.parse(String(request?.body))).toMatchObject({
      store: false,
      input: [expect.objectContaining({ type: 'text' }), { type, mime_type: mime, data: 'AQID' }],
    });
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
    expect(upstream).not.toHaveBeenCalled();
  });

  it('retries once when Gemini is temporarily unavailable', async () => {
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({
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
