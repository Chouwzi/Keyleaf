import { FILE_SUMMARY_PATH, readFileSummary, summaryFileExtension, summaryFileLimit, type FileFormat, type FileSummary } from './fileSummary.ts';
import type { CaptureProjection } from '../bridge-client/hostLink';

export const MAX_SLIDE_PAGE = 1_000;
export type VisualTask = 'vocabulary' | 'formula' | 'code';
export type VisualNoteWriter = (lectureId: string, type: 'math' | 'code', source: string, atMs: number, language?: string) => void;

const imageFormats = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'],
]);

export function visualRecordingId(
  capture: Pick<CaptureProjection, 'captureState' | 'lectureId'>,
  viewedLecture: { id: string; courseId: string } | null | undefined,
  courseId: string,
): string | null {
  return (capture.captureState === 'RECORDING' || capture.captureState === 'PAUSED')
    && viewedLecture?.id === capture.lectureId && viewedLecture?.courseId === courseId
    ? capture.lectureId : null;
}

export function readVisualTask(value: unknown): VisualTask | undefined {
  return value === 'vocabulary' || value === 'formula' || value === 'code' ? value : undefined;
}

export function visualFormat(extension: string, task?: VisualTask): FileFormat | undefined {
  if (extension === 'pdf') return { type: 'document', mimeType: 'application/pdf' };
  const mimeType = imageFormats.get(extension);
  return mimeType && task !== 'vocabulary' ? { type: 'image', mimeType } : undefined;
}

export function visualPage(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^[1-9]\d{0,3}$/.test(value)) return undefined;
  const page = Number(value);
  return page <= MAX_SLIDE_PAGE ? page : undefined;
}

export function readVisualResult(value: unknown, task: VisualTask): FileSummary | null {
  const result = readFileSummary(value);
  if (!result || task === 'vocabulary') return result;
  const original = (value as FileSummary).overview;
  return { ...result, overview: original.replace(/\r\n?/g, '\n').trimEnd().slice(0, 16_000) };
}

export function slideVocabularyTerms(terms: readonly string[]): string[] {
  const known = new Set<string>();
  const result: string[] = [];
  for (const raw of terms) {
    const term = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
    if (term.length < 2 || term.length > 64 || !/^[\p{L}\p{N}][\p{L}\p{N}(). /+&_'’-]*$/u.test(term)) continue;
    const key = term.toLowerCase();
    if (known.has(key)) continue;
    known.add(key);
    result.push(term);
    if (result.length === 16) break;
  }
  return result;
}

export function mergeSlideVocabulary(existing: string, terms: readonly string[]): string {
  const entries = existing.split(/[,;\r\n]+/).map((term) => term.trim()).filter(Boolean);
  const known = new Set(entries.map((term) => term.normalize('NFC').toLowerCase()));
  let result = entries.join(', ');
  let added = false;
  for (const term of slideVocabularyTerms(terms)) {
    if (known.has(term.toLowerCase())) continue;
    const next = result ? result + ', ' + term : term;
    if (next.length > 2_000) break;
    result = next;
    added = true;
  }
  return added ? result : existing;
}

export interface LectureVisual {
  id: string;
  collection: string;
  kind: 'pdf' | 'image';
  name: string;
  extension: string;
  mimeType: string;
  markers: { page: number; atMs: number }[];
}
export type LectureVisualFile = LectureVisual & { bytes: ArrayBuffer };

function startsWith(bytes: Uint8Array, expected: readonly number[]): boolean {
  return expected.every((byte, index) => bytes[index] === byte);
}

export async function makeLectureVisual(file: File, collection: string, atMs: number, pdfOnly = false): Promise<LectureVisualFile> {
  const extension = summaryFileExtension(file.name);
  const format = visualFormat(extension);
  if (!format || pdfOnly && extension !== 'pdf') throw new Error(pdfOnly ? 'Choose a slide PDF.' : 'Choose a PNG, JPEG, or WebP image.');
  if (!file.size) throw new Error('This file is empty.');
  const limit = summaryFileLimit(format);
  if (file.size > limit.bytes) throw new Error(limit.message);
  const contents = await file.arrayBuffer();
  const bytes = new Uint8Array(contents, 0, Math.min(contents.byteLength, 1024));
  const valid = extension === 'pdf' ? new TextDecoder().decode(bytes).includes('%PDF-')
    : extension === 'png' ? startsWith(bytes, [137, 80, 78, 71, 13, 10, 26, 10])
    : extension === 'webp' ? startsWith(bytes, [82, 73, 70, 70]) && startsWith(bytes.subarray(8), [87, 69, 66, 80])
    : startsWith(bytes, [255, 216, 255]);
  if (!valid) throw new Error('This file does not match its format. Choose another copy.');
  return {
    id: crypto.randomUUID(), collection, kind: extension === 'pdf' ? 'pdf' : 'image',
    name: file.name, extension, bytes: contents, mimeType: format.mimeType,
    markers: [{ page: 1, atMs: Number.isFinite(atMs) ? Math.max(0, Math.floor(atMs)) : 0 }],
  };
}

export class VisualServiceUnavailableError extends Error {
  readonly code = 'UNAVAILABLE' as const;

  constructor(message = 'Automatic slide reading is unavailable right now.') {
    super(message);
    this.name = 'VisualServiceUnavailableError';
  }
}

export async function analyzeLectureVisual(visual: LectureVisualFile, task: VisualTask, page: number, signal: AbortSignal): Promise<FileSummary> {
  let response: Response;
  try {
    response = await fetch(FILE_SUMMARY_PATH, {
      method: 'POST', signal, credentials: 'same-origin', redirect: 'error',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Keyleaf-File-Extension': visual.extension,
        'X-Keyleaf-Visual-Task': task,
        ...(visual.kind === 'pdf' && task !== 'vocabulary' ? { 'X-Keyleaf-Slide-Page': String(page) } : {}),
      },
      body: visual.bytes,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new VisualServiceUnavailableError();
  }
  const data: unknown = await response.json().catch(() => null);
  const serverError =
    data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
      ? data.error
      : null;
  if (response.status === 404 || response.status === 405 || response.status === 501 || response.status === 503) {
    throw new VisualServiceUnavailableError(serverError ?? undefined);
  }
  if (!response.ok && serverError) {
    throw new Error(serverError);
  }
  const result = response.ok ? readVisualResult(data, task) : null;
  if (!result) throw new Error('Could not read this file right now. Please try again.');
  return result;
}
