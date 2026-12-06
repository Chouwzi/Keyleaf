import {
  FILE_SUMMARY_PATH,
  readFileSummary,
  summaryFileExtension,
  validateSummaryFile,
} from '../../shared/fileSummary';
import type { SanitizedPcOp } from './pcAiPipeline';

const FAILURE_MESSAGE = 'Could not summarize this file. Please try again.';

export async function summarizeFileAsNotes(file: File, signal: AbortSignal): Promise<SanitizedPcOp[]> {
  const validation = validateSummaryFile(file);
  if (validation) throw new Error(validation);

  const response = await fetch(FILE_SUMMARY_PATH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Keyleaf-File-Extension': summaryFileExtension(file.name),
      'X-Keyleaf-File-Kind': file.type.startsWith('audio/') ? 'audio' : 'auto',
    },
    body: file,
    signal,
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = (result as { error?: unknown } | null)?.error;
    throw new Error(typeof message === 'string' ? message : FAILURE_MESSAGE);
  }
  const summary = readFileSummary(result);
  if (!summary) throw new Error(FAILURE_MESSAGE);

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
    append('h2', 'Summary: ' + name),
    append('paragraph', summary.overview),
    ...(summary.points.length ? [append('bullet', summary.points.map((point) => '- ' + point).join('\n'))] : []),
  ];
}
