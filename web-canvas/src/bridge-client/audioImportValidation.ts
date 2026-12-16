import { MAX_SUMMARY_VIDEO_BYTES, SUMMARY_VIDEO_SIZE_MESSAGE } from '../shared/fileSummary';

export const MAX_IMPORT_AUDIO_BYTES = 100 * 1024 * 1024;
export const IMPORT_AUDIO_SIZE_MESSAGE = 'Choose an audio file that is 100 MB or smaller.';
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
  | { ok: true; title: string; filename: string; videoExtension: 'mp4' | 'webm' | null }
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

  const dotIdx = filename.lastIndexOf('.');
  const extension = dotIdx >= 0 ? filename.slice(dotIdx + 1).toLowerCase() : '';
  const videoFormat = baseMime ? baseMime.replace(/^video\//, '') : extension;
  const videoExtension = (baseMime.startsWith('video/') || !baseMime) &&
    (videoFormat === 'mp4' || videoFormat === 'webm') ? videoFormat : null;
  const isAudio = baseMime ? AUDIO_MIME_RE.test(baseMime) : ALLOWED_AUDIO_EXTENSIONS.has(extension);
  if (!videoExtension && !isAudio) {
    return { ok: false, reason: 'Choose an audio file or an MP4 or WebM video.' };
  }
  if (file.size > (videoExtension ? MAX_SUMMARY_VIDEO_BYTES : MAX_IMPORT_AUDIO_BYTES)) {
    return { ok: false, reason: videoExtension ? SUMMARY_VIDEO_SIZE_MESSAGE : IMPORT_AUDIO_SIZE_MESSAGE };
  }

  return {
    ok: true,
    title: sanitizeImportedAudioTitle(file.name),
    filename,
    videoExtension,
  };
}
