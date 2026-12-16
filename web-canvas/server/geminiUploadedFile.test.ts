import { describe, expect, it, vi } from 'vitest';
import { withGeminiUploadedFile } from './geminiUploadedFile.ts';

const mimeType = 'application/msword';
async function* documentBytes() {
  yield Buffer.from('sample Word content');
}

describe('Gemini Word file sessions', () => {
  it.each([401, 403])('reports a denied upload as a local Gemini settings error (%i)', async (status) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status }));
    const useFile = vi.fn();
    await expect(withGeminiUploadedFile({
      label: 'Word file',
      source: documentBytes(), mimeType, apiKey: 'test-key',
      signal: new AbortController().signal, fetchImpl, onUpload() {},
    }, useFile)).rejects.toMatchObject({
      status: 503, message: 'Gemini access was denied. Check your local server settings.',
    });
    expect(useFile).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.com/upload/v1beta/files?upload_id=test&upload_protocol=resumable',
    'https://generativelanguage.googleapis.com/another-path?upload_id=test&upload_protocol=resumable',
    'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=test&upload_id=other&upload_protocol=resumable',
  ])('rejects untrusted upload session URLs', async (url) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {
      headers: { 'X-Goog-Upload-URL': url },
    }));
    const useFile = vi.fn();
    await expect(withGeminiUploadedFile({
      label: 'Word file',
      source: documentBytes(), mimeType, apiKey: 'test-key',
      signal: AbortSignal.timeout(10_000), fetchImpl, onUpload() {},
    }, useFile)).rejects.toThrow('invalid upload session');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(useFile).not.toHaveBeenCalled();
  });

  it('deletes the temporary Gemini file even if generation fails', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, {
        headers: { 'X-Goog-Upload-URL': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=test&upload_protocol=resumable' },
      }))
      .mockResolvedValueOnce(Response.json({ file: { name: 'files/keyleaf-test', state: 'ACTIVE' } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const useFile = vi.fn().mockRejectedValueOnce(new Error('generation failed'));
    await expect(withGeminiUploadedFile({
      label: 'Word file',
      source: documentBytes(), mimeType, apiKey: 'test-key',
      signal: AbortSignal.timeout(10_000), fetchImpl, onUpload() {},
    }, useFile)).rejects.toThrow('generation failed');
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'https://generativelanguage.googleapis.com/v1beta/files/keyleaf-test',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});
