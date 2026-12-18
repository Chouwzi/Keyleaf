export const FILE_SUMMARY_PATH = '/__file_summary';
export const VIDEO_AUDIO_IMPORT_PATH = '/__video_audio_import';
export const VIDEO_AUDIO_DURATION_HEADER = 'X-Keyleaf-Audio-Duration-Ms';
export const FILE_SUMMARY_STREAM = 'application/x-ndjson';
export const MAX_SUMMARY_FILE_BYTES = 200 * 1024 * 1024;
export const MAX_SUMMARY_PDF_BYTES = 50_000_000;
export const MAX_VISUAL_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_SUMMARY_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_SUMMARY_FILES = 10;
export const SUMMARY_FILE_SIZE_MESSAGE = 'Choose a file that is 200 MB or smaller.';
export const SUMMARY_PDF_SIZE_MESSAGE = 'Choose a PDF that is 50 MB or smaller.';
export const SUMMARY_VIDEO_SIZE_MESSAGE = 'Choose a video that is 2 GB or smaller.';

export type FileSummaryProgress =
  | { stage: 'uploading' | 'extracting'; percent: number | null }
  | { stage: 'preparing' | 'summarizing' | 'switchingModel' | 'saving' };

export type LectureFileImporter = (
  lectureId: string,
  file: File,
  signal: AbortSignal,
  onProgress?: (progress: FileSummaryProgress) => void,
) => Promise<void>;

export type CourseFileImporter = (
  courseId: string,
  file: File,
  signal: AbortSignal,
  onProgress?: (progress: FileSummaryProgress) => void,
) => Promise<void>;

export type FileSummaryEvent =
  | { type: 'progress'; progress: FileSummaryProgress }
  | { type: 'result'; summary: FileSummary }
  | { type: 'error'; error: string };

export function readFileSummaryProgress(value: unknown): FileSummaryProgress | null {
  if (!value || typeof value !== 'object') return null;
  const { stage, percent } = value as { stage?: unknown; percent?: unknown };
  switch (stage) {
    case 'uploading':
    case 'extracting':
      return percent === null || (typeof percent === 'number' && Number.isFinite(percent) &&
        percent >= 0 && percent <= 100) ? { stage, percent } : null;
    case 'preparing':
    case 'summarizing':
    case 'switchingModel':
    case 'saving':
      return { stage };
    default:
      return null;
  }
}

export type FileFormat = { type: 'document' | 'audio' | 'video' | 'image'; mimeType: string; word?: true };

const fileFormats = new Map<string, FileFormat>([
  ['pdf', { type: 'document', mimeType: 'application/pdf' }],
  ['doc', { type: 'document', mimeType: 'application/msword', word: true }],
  ['docx', { type: 'document', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', word: true }],
  ['wav', { type: 'audio', mimeType: 'audio/wav' }],
  ['mp3', { type: 'audio', mimeType: 'audio/mp3' }],
  ['m4a', { type: 'audio', mimeType: 'audio/m4a' }],
  ['aac', { type: 'audio', mimeType: 'audio/aac' }],
  ['ogg', { type: 'audio', mimeType: 'audio/ogg' }],
  ['opus', { type: 'audio', mimeType: 'audio/opus' }],
  ['flac', { type: 'audio', mimeType: 'audio/flac' }],
  ['aiff', { type: 'audio', mimeType: 'audio/aiff' }],
  ['mp4', { type: 'video', mimeType: 'video/mp4' }],
  ['mov', { type: 'video', mimeType: 'video/mov' }],
  ['m4v', { type: 'video', mimeType: 'video/mp4' }],
  ['mkv', { type: 'video', mimeType: 'video/x-matroska' }],
  ['3gp', { type: 'video', mimeType: 'video/3gpp' }],
  ['webm', { type: 'video', mimeType: 'video/webm' }],
  ['avi', { type: 'video', mimeType: 'video/avi' }],
  ['mpeg', { type: 'video', mimeType: 'video/mpeg' }],
  ['mpg', { type: 'video', mimeType: 'video/mpeg' }],
  ['wmv', { type: 'video', mimeType: 'video/wmv' }],
]);

export const SUMMARY_FILE_ACCEPT = [...fileFormats.keys()].map((ext) => `.${ext}`).join(',');
export const AUDIO_VIDEO_IMPORT_ACCEPT = ['audio/*', ...Array.from(fileFormats)
  .filter(([, format]) => format.type === 'audio' || format.type === 'video')
  .map(([extension]) => `.${extension}`)].join(',');

export function summaryFileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

export function summaryFileFormat(extension: string, isWebmAudio: boolean): FileFormat | undefined {
  if (extension === 'webm' && isWebmAudio) return { type: 'audio', mimeType: 'audio/webm' };
  return fileFormats.get(extension);
}

export function summaryFileLimit(format: FileFormat): { bytes: number; message: string } {
  if (format.type === 'image') return { bytes: MAX_VISUAL_IMAGE_BYTES, message: 'Choose an image that is 8 MB or smaller.' };
  if (format.type === 'video') return { bytes: MAX_SUMMARY_VIDEO_BYTES, message: SUMMARY_VIDEO_SIZE_MESSAGE };
  if (format.mimeType === 'application/pdf') return { bytes: MAX_SUMMARY_PDF_BYTES, message: SUMMARY_PDF_SIZE_MESSAGE };
  return { bytes: MAX_SUMMARY_FILE_BYTES, message: SUMMARY_FILE_SIZE_MESSAGE };
}

export function validateSummaryFile(file: Pick<File, 'name' | 'size' | 'type'>): string | null {
  const format = summaryFileFormat(summaryFileExtension(file.name), file.type.startsWith('audio/'));
  if (!format) {
    return 'Choose a supported Word, PDF, audio, or video file.';
  }
  if (file.size === 0) return 'This file is empty.';
  const { bytes, message } = summaryFileLimit(format);
  return file.size > bytes ? message : null;
}

export interface FileSummary {
  overview: string;
  points: string[];
}

export function readFileSummary(value: unknown): FileSummary | null {
  if (!value || typeof value !== 'object') return null;
  const { overview, points } = value as Partial<FileSummary>;
  if (typeof overview !== 'string' || !overview.trim() || !Array.isArray(points)) return null;

  const cleanPoints: string[] = [];
  for (const point of points.slice(0, 16)) {
    if (typeof point !== 'string') return null;
    const clean = point.replace(/\s+/g, ' ').trim().slice(0, 1_000);
    if (clean) cleanPoints.push(clean);
  }
  return { overview: overview.replace(/\s+/g, ' ').trim().slice(0, 4_000), points: cleanPoints };
}
