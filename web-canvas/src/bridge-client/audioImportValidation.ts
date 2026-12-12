export const MAX_IMPORT_AUDIO_BYTES = 100 * 1024 * 1024;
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

const ALLOWED_EXACT_VIDEO_MIMES: ReadonlySet<string> = new Set([
  'video/webm',
  'video/mp4',
]);

const AUDIO_MIME_RE = /^audio\/[a-z0-9.+-]+$/i;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export type AudioImportValidationResult =
  | { ok: true; title: string; filename: string }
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
    return { ok: false, reason: 'Audio file is empty.' };
  }
  if (file.size > MAX_IMPORT_AUDIO_BYTES) {
    return { ok: false, reason: 'Audio file exceeds the 100 MB size limit.' };
  }

  const filename = sanitizeImportedAudioFilename(file.name);
  const baseMime = String(file.type ?? '')
    .split(';')[0]
    ?.trim()
    .toLowerCase() ?? '';

  if (baseMime.length > 0) {
    if (!AUDIO_MIME_RE.test(baseMime) && !ALLOWED_EXACT_VIDEO_MIMES.has(baseMime)) {
      return { ok: false, reason: 'Unsupported audio file type.' };
    }
  } else {
    const dotIdx = filename.lastIndexOf('.');
    const ext = dotIdx >= 0 ? filename.slice(dotIdx + 1).toLowerCase() : '';
    if (!ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
      return { ok: false, reason: 'Unsupported audio file type.' };
    }
  }

  return {
    ok: true,
    title: sanitizeImportedAudioTitle(file.name),
    filename,
  };
}
