import {
  MAX_SUMMARY_FILE_BYTES,
  MAX_SUMMARY_VIDEO_BYTES,
  SUMMARY_FILE_SIZE_MESSAGE,
  SUMMARY_VIDEO_SIZE_MESSAGE,
  summaryFileExtension,
  summaryFileFormat,
} from '../shared/fileSummary';

export const MAX_IMPORT_AUDIO_BYTES = MAX_SUMMARY_FILE_BYTES;
export const MAX_IMPORT_TITLE_LENGTH = 120;
const MAX_IMPORT_FILENAME_LENGTH = 160;

const ALLOWED_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp3',
  'wav',
  'webm',
  'ogg',
  'opus',
  'm4a',
  'aac',
  'flac',
  'mp4',
]);

const AUDIO_MIME_RE = /^audio\/[a-z0-9.+-]+$/i;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export type AudioImportValidationResult =
  | { ok: true; title: string; filename: string; videoExtension: string | null }
  | { ok: false; reason: string };

export function sanitizeImportedAudioFilename(rawName: string | undefined): string {
  const cleaned = String(rawName ?? '')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/^.*[/\\]/, '')
    .replace(/\.\.+/g, '.')
    .trim()
    .slice(0, MAX_IMPORT_FILENAME_LENGTH);
  return cleaned || 'imported_audio.webm';
}

export function sanitizeImportedAudioTitle(rawName: string | undefined): string {
  const baseName = String(rawName ?? '')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/^.*[/\\]/, '')
    .replace(/\.[^/.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_IMPORT_TITLE_LENGTH)
    .trim();
  return baseName || 'Imported Audio';
}

export function validateImportedAudioFile(
  file: File | null | undefined,
): AudioImportValidationResult {
  if (!file || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, reason: 'This file is empty.' };
  }

  const filename = sanitizeImportedAudioFilename(file.name);
  const baseMime = String(file.type ?? '')
    .split(';')[0]
    ?.trim()
    .toLowerCase() ?? '';

  const extension = summaryFileExtension(file.name);
  const format = summaryFileFormat(extension, AUDIO_MIME_RE.test(baseMime));
  const genericMime = !baseMime || baseMime === 'application/octet-stream';
  const videoExtension = format?.type === 'video' &&
    (genericMime || baseMime.startsWith('video/') || baseMime.startsWith('audio/')) ? extension : null;
  const audioContainerMime = format?.type === 'audio' &&
    ((extension === 'ogg' && baseMime === 'video/ogg') ||
      (extension === 'm4a' && baseMime === 'video/mp4'));
  const isAudio = AUDIO_MIME_RE.test(baseMime) ||
    audioContainerMime ||
    ((genericMime || baseMime === 'application/ogg') &&
      (format?.type === 'audio' || ALLOWED_AUDIO_EXTENSIONS.has(extension)));
  if (!videoExtension && !isAudio) {
    return { ok: false, reason: 'Choose a supported audio or video file.' };
  }
  if (file.size > (videoExtension ? MAX_SUMMARY_VIDEO_BYTES : MAX_IMPORT_AUDIO_BYTES)) {
    return { ok: false, reason: videoExtension ? SUMMARY_VIDEO_SIZE_MESSAGE : SUMMARY_FILE_SIZE_MESSAGE };
  }

  return {
    ok: true,
    title: sanitizeImportedAudioTitle(file.name),
    filename,
    videoExtension,
  };
}
