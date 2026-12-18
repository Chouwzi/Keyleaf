import {
  FILE_SUMMARY_PATH,
  FILE_SUMMARY_STREAM,
  readFileSummary,
  readFileSummaryProgress,
  summaryFileExtension,
  validateSummaryFile,
  type FileSummary,
  type FileSummaryEvent,
  type FileSummaryProgress,
} from '../../shared/fileSummary';
import { escapeMarkdownText } from '../../shared/markdownText';
import { isLoopbackHost } from '../pwa/cloudSyncClient';
import type { SanitizedPcOp } from './pcAiPipeline';

const FAILURE_MESSAGE = 'Could not summarize this file. Please try again.';
const STAGE_ORDER: Record<FileSummaryProgress['stage'], number> = {
  uploading: 0,
  preparing: 1,
  extracting: 2,
  summarizing: 3,
  switchingModel: 4,
  saving: 5,
};

function requestSummary(
  file: File,
  signal: AbortSignal,
  onProgress?: (progress: FileSummaryProgress) => void,
): Promise<FileSummary> {
  signal.throwIfAborted();
  if (typeof window === 'undefined' || !isLoopbackHost(window.location.hostname)) {
    return Promise.reject(new Error('Open the local Keyleaf web app to summarize this file.'));
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let cursor = 0;
    let summary: FileSummary | null = null;
    let error: string | undefined;
    let currentStage = 0;
    const report = (progress: FileSummaryProgress) => {
      const stage = STAGE_ORDER[progress.stage];
      if (signal.aborted || stage < currentStage) return;
      currentStage = stage;
      onProgress?.(progress);
    };
    const abort = () => xhr.abort();
    const isStream = () => xhr.getResponseHeader('content-type')?.startsWith(FILE_SUMMARY_STREAM);
    const consume = () => {
      if (!isStream()) return;
      const data = xhr.responseText;
      for (let end = data.indexOf('\n', cursor); end !== -1; end = data.indexOf('\n', cursor)) {
        const line = data.slice(cursor, end);
        cursor = end + 1;
        try {
          const event = JSON.parse(line) as FileSummaryEvent;
          if (event.type === 'progress') {
            const progress = readFileSummaryProgress(event.progress);
            if (progress) report(progress);
          }
          if (event.type === 'result') summary = readFileSummary(event.summary);
          if (event.type === 'error') error = typeof event.error === 'string' ? event.error : FAILURE_MESSAGE;
        } catch {
          error = FAILURE_MESSAGE;
        }
      }
    };

    xhr.open('POST', FILE_SUMMARY_PATH);
    xhr.setRequestHeader('Accept', FILE_SUMMARY_STREAM);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Keyleaf-File-Extension', summaryFileExtension(file.name));
    xhr.setRequestHeader('X-Keyleaf-File-Kind', file.type.startsWith('audio/') ? 'audio' : 'auto');
    xhr.upload.onprogress = (event) => {
      const percent = event.lengthComputable && event.total > 0
        ? Math.min(100, Math.floor(100 * event.loaded / event.total))
        : null;
      report({ stage: 'uploading', percent });
    };
    xhr.upload.onload = () => report({ stage: 'preparing' });
    xhr.onprogress = consume;
    xhr.onload = () => {
      if (isStream()) {
        consume();
      } else {
        try {
          const body: unknown = JSON.parse(xhr.responseText);
          summary = readFileSummary(body);
          const message = (body as { error?: unknown } | null)?.error;
          if (typeof message === 'string') error = message;
        } catch {
          error = FAILURE_MESSAGE;
        }
      }
      if (!error && summary && xhr.status >= 200 && xhr.status < 300) resolve(summary);
      else reject(new Error(error ?? FAILURE_MESSAGE));
    };
    xhr.onerror = () => reject(new Error(FAILURE_MESSAGE));
    xhr.onabort = () => reject(signal.reason ?? new DOMException('Upload canceled.', 'AbortError'));
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    try {
      xhr.send(file);
    } catch (cause) {
      signal.removeEventListener('abort', abort);
      reject(cause);
    }
  });
}

export async function summarizeFileAsNotes(
  file: File,
  signal: AbortSignal,
  onProgress?: (progress: FileSummaryProgress) => void,
): Promise<SanitizedPcOp[]> {
  const validation = validateSummaryFile(file);
  if (validation) throw new Error(validation);

  const summary = await requestSummary(file, signal, onProgress);

  const name = file.name.replace(/[^\p{L}\p{N} ._()-]/gu, ' ').trim().slice(0, 160);
  const append = (type: 'h2' | 'paragraph' | 'bullet', contentMd: string): SanitizedPcOp => ({
    kind: 'append',
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 0,
    status: 'stable',
  });
  return [
    append('h2', 'Summary: ' + escapeMarkdownText(name)),
    append('paragraph', escapeMarkdownText(summary.overview)),
    ...(summary.points.length ? [append('bullet', summary.points.map((point) => '- ' + escapeMarkdownText(point)).join('\n'))] : []),
  ];
}
