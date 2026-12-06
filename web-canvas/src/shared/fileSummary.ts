export const FILE_SUMMARY_PATH = '/__file_summary';
export const MAX_SUMMARY_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_SUMMARY_FILES = 10;
export const SUMMARY_FILE_SIZE_MESSAGE = 'Choose a file that is 50 MB or smaller.';

type FileFormat = { type: 'document' | 'audio' | 'video'; mimeType: string };

const fileFormats = new Map<string, FileFormat>([
  ['pdf', { type: 'document', mimeType: 'application/pdf' }],
  ['doc', { type: 'document', mimeType: 'application/msword' }],
  ['docx', { type: 'document', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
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
  ['webm', { type: 'video', mimeType: 'video/webm' }],
  ['avi', { type: 'video', mimeType: 'video/avi' }],
  ['mpeg', { type: 'video', mimeType: 'video/mpeg' }],
  ['mpg', { type: 'video', mimeType: 'video/mpeg' }],
  ['wmv', { type: 'video', mimeType: 'video/wmv' }],
]);

export const SUMMARY_FILE_ACCEPT = [...fileFormats.keys()].map((ext) => `.${ext}`).join(',');

export function summaryFileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

export function summaryFileFormat(extension: string, isWebmAudio: boolean): FileFormat | undefined {
  if (extension === 'webm' && isWebmAudio) return { type: 'audio', mimeType: 'audio/webm' };
  return fileFormats.get(extension);
}

export function validateSummaryFile(file: Pick<File, 'name' | 'size'>): string | null {
  if (!summaryFileFormat(summaryFileExtension(file.name), false)) {
    return 'Choose a supported Word, PDF, audio, or video file.';
  }
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_SUMMARY_FILE_BYTES) return SUMMARY_FILE_SIZE_MESSAGE;
  return null;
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
