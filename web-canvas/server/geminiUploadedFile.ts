import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
const UPLOAD_PATH = '/upload/v1beta/files';
const UPLOAD_URL = GEMINI_ORIGIN + UPLOAD_PATH;
const FILE_NAME = /^files\/[a-z0-9-]{1,128}$/i;
const UPLOAD_ID = /^[A-Za-z0-9_-]{1,4096}$/;

export class GeminiUploadedFileError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function parseUploadId(header: string | null): string | null {
  if (!header) return null;
  try {
    const source = new URL(header);
    if (source.origin !== GEMINI_ORIGIN || source.pathname !== UPLOAD_PATH ||
        source.username || source.password || source.hash ||
        source.searchParams.get('upload_protocol') !== 'resumable') return null;
    const ids = source.searchParams.getAll('upload_id');
    return ids.length === 1 && ids[0] && UPLOAD_ID.test(ids[0]) ? ids[0] : null;
  } catch {
    return null;
  }
}

async function checkResponse(response: Response, label: string): Promise<void> {
  if (response.ok) return;
  await response.body?.cancel().catch(() => {});
  if (response.status === 401 || response.status === 403) {
    throw new GeminiUploadedFileError(503, 'Gemini access was denied. Check your local server settings.');
  }
  if (response.status === 413) throw new GeminiUploadedFileError(422, `Gemini could not accept this ${label} at its current size.`);
  if (response.status === 400 || response.status === 415) {
    throw new GeminiUploadedFileError(422, `Gemini could not read this ${label}. Try another copy.`);
  }
  if (response.status === 429) {
    throw new GeminiUploadedFileError(429, 'Gemini has reached its file upload limit. Try again later.');
  }
  if (response.status === 503) {
    throw new GeminiUploadedFileError(503, 'Gemini file uploads are temporarily unavailable. Try again shortly.');
  }
  throw new GeminiUploadedFileError(502, `Could not send the ${label} to Gemini. Please try again.`);
}

interface GeminiUploadedFileOptions {
  label: 'Word file' | 'PDF' | 'audio file';
  source: AsyncIterable<Buffer> | Blob;
  mimeType: string;
  apiKey: string;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
  onUpload: () => void;
}

export async function withGeminiUploadedFile<T>(
  { source, mimeType, apiKey, signal, fetchImpl, onUpload, label }: GeminiUploadedFileOptions,
  useFile: (uri: string) => Promise<T>,
): Promise<T> {
  let directory: string | undefined;
  const auth = { 'x-goog-api-key': apiKey };
  let resourceUrl: string | undefined;
  try {
    let file: Blob;
    if (source instanceof Blob) {
      file = source;
    } else {
      directory = await mkdtemp(join(tmpdir(), 'keyleaf-upload-'));
      const path = join(directory, 'source');
      await pipeline(source, createWriteStream(path), { signal });
      file = await openAsBlob(path);
    }
    onUpload();
    const session = await fetchImpl(UPLOAD_URL, {
      method: 'POST',
      headers: {
        ...auth,
        'Content-Type': 'application/json',
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(file.size),
        'X-Goog-Upload-Header-Content-Type': mimeType,
      },
      body: JSON.stringify({ file: { display_name: label === 'PDF' ? 'Keyleaf slide PDF' : 'Keyleaf ' + label } }),
      redirect: 'error',
      signal,
    });
    await checkResponse(session, label);
    const uploadId = parseUploadId(session.headers.get('X-Goog-Upload-URL'));
    await session.body?.cancel();
    if (!uploadId) throw new GeminiUploadedFileError(502, 'Gemini returned an invalid upload session.');
    const uploadTarget = new URL(UPLOAD_URL);
    uploadTarget.searchParams.set('upload_id', uploadId);
    uploadTarget.searchParams.set('upload_protocol', 'resumable');
    const upload = await fetchImpl(uploadTarget, {
      method: 'POST',
      headers: {
        'Content-Type': mimeType,
        'Content-Length': String(file.size),
        'X-Goog-Upload-Offset': '0',
        'X-Goog-Upload-Command': 'upload, finalize',
      },
      body: file,
      redirect: 'error',
      signal,
    });
    await checkResponse(upload, label);
    const registration = await upload.json() as { file?: { name?: unknown; state?: string } };
    const name = registration.file?.name;
    if (typeof name !== 'string' || !FILE_NAME.test(name)) {
      throw new GeminiUploadedFileError(502, `Gemini did not return a valid ${label} reference.`);
    }
    resourceUrl = GEMINI_ORIGIN + '/v1beta/' + name;
    let state = registration.file?.state;
    while (state === 'PROCESSING') {
      await delay(2_000, undefined, { signal });
      const status = await fetchImpl(resourceUrl, { headers: auth, redirect: 'error', signal });
      await checkResponse(status, label);
      state = ((await status.json()) as { state?: string }).state;
    }
    if (state !== 'ACTIVE') {
      throw new GeminiUploadedFileError(422, `Gemini could not prepare this ${label}. Try another copy.`);
    }
    return await useFile(resourceUrl);
  } finally {
    try {
      if (resourceUrl) {
        const cleanup = await fetchImpl(resourceUrl, {
          method: 'DELETE',
          headers: auth,
          redirect: 'error',
          signal: AbortSignal.timeout(8_000),
        }).catch(() => null);
        await cleanup?.body?.cancel().catch(() => {});
      }
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}
