import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { addAbortSignal } from 'node:stream';
import {
  FILE_SUMMARY_PATH,
  FILE_SUMMARY_STREAM,
  VIDEO_AUDIO_DURATION_HEADER,
  VIDEO_AUDIO_IMPORT_PATH,
  summaryFileFormat,
  summaryFileLimit,
  type FileFormat,
  type FileSummary,
  type FileSummaryEvent,
  type FileSummaryProgress,
} from '../src/shared/fileSummary.ts';
import { createGeminiFileSummarizer, GeminiFileSummaryError, type GeminiSummaryInput } from './geminiFileSummary.ts';
import { readVisualTask, visualFormat, visualPage } from '../src/shared/lectureVisuals.ts';
import { GeminiUploadedFileError, withGeminiUploadedFile } from './geminiUploadedFile.ts';
import { isLocalAiRequest } from './localAiRequest.ts';
import { extractVideoAudio, VideoAudioError, withExtractedVideoAudio, type VideoAudioTools } from './videoAudio.ts';

const MAX_ACTIVE_SUMMARIES = 2;
// Leave room for base64 and the JSON envelope within a 20 MB inline audio request.
export const MAX_INLINE_SUMMARY_BYTES = 14 * 1024 * 1024;

class SummaryError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function reply(res: ServerResponse, status: number, data: FileSummary | { error: string }): void {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function closeOversizedUpload(req: IncomingMessage, res: ServerResponse): void {
  const socket = req.socket;
  if (socket.destroyed) return;
  req.on('error', () => {
    // Closing the connection can interrupt the remaining request body.
  });
  req.pause();
  res.shouldKeepAlive = false;
  if (!res.headersSent) res.setHeader('Connection', 'close');
  const deadline = setTimeout(() => socket.destroy(), 2_000);
  deadline.unref();
  socket.once('close', () => clearTimeout(deadline));
  res.once('finish', () => socket.destroySoon());
}

async function* checkedUpload(
  req: IncomingMessage,
  media: FileFormat,
  signal: AbortSignal,
): AsyncGenerator<Buffer> {
  const { bytes: limit, message: sizeMessage } = summaryFileLimit(media);
  if (Number(req.headers['content-length']) > limit) {
    throw new SummaryError(413, sizeMessage);
  }
  let bytes = 0;
  addAbortSignal(signal, req);
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > limit) {
      throw new SummaryError(413, sizeMessage);
    }
    yield chunk;
  }
  if (!bytes) throw new SummaryError(400, 'This file is empty.');
}

async function bufferUpload(source: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function summaryResponse(req: IncomingMessage, res: ServerResponse) {
  const stream = req.headers.accept === FILE_SUMMARY_STREAM;
  const write = (event: FileSummaryEvent) => {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      res.setHeader('Content-Type', FILE_SUMMARY_STREAM + '; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
    res.write(JSON.stringify(event) + '\n');
  };
  return {
    progress(progress: FileSummaryProgress) {
      if (stream) write({ type: 'progress', progress });
    },
    success(summary: FileSummary) {
      if (!stream) return reply(res, 200, summary);
      write({ type: 'result', summary });
      if (!res.destroyed && !res.writableEnded) res.end();
    },
    failure(status: number, error: string) {
      if (!stream || !res.headersSent) return reply(res, status, { error });
      write({ type: 'error', error });
      if (!res.destroyed && !res.writableEnded) res.end();
    },
  };
}

export function createFileSummaryMiddleware(
  apiKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
  mediaTools: VideoAudioTools = {},
) {
  const key = apiKey?.trim();
  const summarize = key ? createGeminiFileSummarizer(key, fetchImpl) : undefined;
  let active = 0;
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const extractOnly = req.url === VIDEO_AUDIO_IMPORT_PATH;
    if ((!extractOnly && req.url !== FILE_SUMMARY_PATH) || req.method !== 'POST') {
      next();
      return;
    }

    if (!isLocalAiRequest(req)) {
      reply(res, 403, { error: extractOnly
        ? 'Open Keyleaf on this computer to import videos.'
        : 'Open Keyleaf on this computer to summarize files.' });
      return;
    }
    if (!extractOnly && !summarize) {
      reply(res, 503, { error: 'Connect Gemini on the local Keyleaf server to summarize files.' });
      return;
    }
    const extension = req.headers['x-keyleaf-file-extension'];
    const visualHeader = req.headers['x-keyleaf-visual-task'];
    const task = readVisualTask(visualHeader);
    const pageHeader = req.headers['x-keyleaf-slide-page'];
    const page = visualPage(pageHeader);
    if (visualHeader !== undefined && !task ||
      task && ((extension === 'pdf' && task !== 'vocabulary') ? !page : pageHeader !== undefined)) {
      reply(res, 400, { error: 'Choose a valid slide or image action.' });
      return;
    }
    const media = typeof extension === 'string'
      ? task ? visualFormat(extension, task) : summaryFileFormat(extension, req.headers['x-keyleaf-file-kind'] === 'audio')
      : undefined;
    if (extractOnly && media?.type !== 'video') {
      reply(res, 415, { error: 'Choose a supported video file.' });
      return;
    }
    if (!media || req.headers['content-type'] !== 'application/octet-stream') {
      reply(res, 415, { error: task ? 'Choose a supported PDF or image.' : 'Choose a supported Word, PDF, audio, or video file.' });
      return;
    }
    if (active >= MAX_ACTIVE_SUMMARIES) {
      reply(res, 429, { error: extractOnly
        ? 'Other files are still being processed. Try again shortly.'
        : 'Other files are still being summarized. Try again shortly.' });
      return;
    }

    const disconnect = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) disconnect.abort();
    });
    const response = summaryResponse(req, res);
    const isVideo = media.type === 'video';
    const isPdf = media.mimeType === 'application/pdf';
    const mimeType = isVideo ? 'audio/mp3' : media.mimeType;
    const size = Number(req.headers['content-length']);
    const useFileUpload = (isPdf || media.word || media.type === 'audio')
      && (!Number.isSafeInteger(size) || size > MAX_INLINE_SUMMARY_BYTES);
    const preparationTimeout = AbortSignal.timeout(30 * 60_000);
    const preparationSignal = AbortSignal.any([disconnect.signal, preparationTimeout]);
    let summaryTimeout: AbortSignal | undefined;
    const generateSummary = async (input: GeminiSummaryInput): Promise<FileSummary> => {
      preparationSignal.throwIfAborted();
      summaryTimeout = AbortSignal.timeout(180_000);
      const signal = AbortSignal.any([preparationSignal, summaryTimeout]);
      const type = media.type === 'video' ? 'audio' : media.type;
      response.progress({ stage: 'summarizing' });
      const result = await summarize!({ type, mimeType }, input, signal,
        () => response.progress({ stage: 'switchingModel' }), task ? { task, ...(page ? { page } : {}) } : undefined);
      signal.throwIfAborted();
      return result;
    };
    active += 1;
    void (async () => {
      try {
        const source = checkedUpload(req, media, preparationSignal);
        if (extractOnly) {
          const { audio, durationMs } = await extractVideoAudio(source, preparationSignal, () => {}, mediaTools);
          preparationSignal.throwIfAborted();
          res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Content-Length': audio.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            [VIDEO_AUDIO_DURATION_HEADER]: durationMs,
          }).end(audio);
          return;
        }
        let summary: FileSummary;
        const upload = (input: AsyncIterable<Buffer> | Blob) => withGeminiUploadedFile({
          source: input, mimeType, apiKey: key!, signal: preparationSignal, fetchImpl,
          onUpload: () => response.progress({ stage: 'preparing' }),
          label: isPdf ? 'PDF' : media.word ? 'Word file' : 'audio file',
        }, (uri) => generateSummary({ uri }));
        if (useFileUpload) {
          summary = await upload(source);
        } else if (isVideo) {
          summary = await withExtractedVideoAudio(source, preparationSignal, (percent) =>
            response.progress({ stage: 'extracting', percent }), mediaTools, async ({ path, size: audioSize }) => {
            if (audioSize > MAX_INLINE_SUMMARY_BYTES) return upload(await openAsBlob(path));
            const audio = await readFile(path, { signal: preparationSignal });
            return generateSummary({ data: audio.toString('base64') });
          });
        } else {
          const data = await bufferUpload(source);
          summary = await generateSummary({ data: data.toString('base64') });
        }
        disconnect.signal.throwIfAborted();
        response.success(summary);
      } catch (error) {
        if (error instanceof SummaryError && error.status === 413) closeOversizedUpload(req, res);
        if (error instanceof SummaryError || error instanceof VideoAudioError ||
            error instanceof GeminiUploadedFileError || error instanceof GeminiFileSummaryError) {
          response.failure(error.status, error.message);
        } else if (preparationTimeout.aborted || summaryTimeout?.aborted) {
          response.failure(504, 'This file took too long to process. Try a shorter file.');
        } else {
          response.failure(502, extractOnly
            ? 'Could not import this video. Please try again.'
            : 'Could not summarize this file. Please try again.');
        }
      } finally {
        active -= 1;
      }
    })();
  };
}
