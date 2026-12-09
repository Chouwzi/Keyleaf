/**
 * Spoken language used when speech is turned into text. This stays on the
 * device: it is a capture setting, not part of the saved notebook, so it never
 * travels to the host or the server contract.
 */

export interface TranscriptLanguageOption {
  value: string;
  label: string;
}

/** Languages offered for transcription, as BCP-47 tags. */
export const TRANSCRIPT_LANGUAGES: ReadonlyArray<TranscriptLanguageOption> = [
  { value: 'vi-VN', label: 'Vietnamese' },
  { value: 'en-US', label: 'English (US)' },
  { value: 'en-GB', label: 'English (UK)' },
  { value: 'ja-JP', label: 'Japanese' },
  { value: 'ko-KR', label: 'Korean' },
  { value: 'zh-CN', label: 'Chinese (Simplified)' },
  { value: 'fr-FR', label: 'French' },
  { value: 'de-DE', label: 'German' },
  { value: 'es-ES', label: 'Spanish' },
];

export const DEFAULT_TRANSCRIPT_LANGUAGE = 'vi-VN';

export const TRANSCRIPT_LANGUAGE_STORAGE_KEY = 'keyleaf_transcript_language_v1';

const LANGUAGE_TAG_RE = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;

/** Keeps a stored or typed language on a plain BCP-47 tag. */
export function normalizeTranscriptLanguage(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_TRANSCRIPT_LANGUAGE;
  const trimmed = raw.trim();
  return LANGUAGE_TAG_RE.test(trimmed) ? trimmed : DEFAULT_TRANSCRIPT_LANGUAGE;
}

/**
 * The two-letter code a speech model expects. Whisper and most transcription
 * routes take ISO-639-1 (`vi`, `en`), not the full BCP-47 tag the browser
 * recogniser needs (`vi-VN`, `en-US`), so the region is dropped here.
 */
export function toSpeechModelLanguage(language: string): string {
  return normalizeTranscriptLanguage(language).split('-')[0]!.toLowerCase();
}

function resolveDefaultStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    return null;
  }
  return null;
}

/** Reads the chosen spoken language, falling back to the default on any failure. */
export function readStoredTranscriptLanguage(storage?: Storage | null): string {
  const target = resolveDefaultStorage(storage);
  if (!target) return DEFAULT_TRANSCRIPT_LANGUAGE;
  try {
    return normalizeTranscriptLanguage(target.getItem(TRANSCRIPT_LANGUAGE_STORAGE_KEY));
  } catch {
    return DEFAULT_TRANSCRIPT_LANGUAGE;
  }
}

/** Saves the chosen spoken language, ignoring quota or read-only storage errors. */
export function writeStoredTranscriptLanguage(language: string, storage?: Storage | null): void {
  const target = resolveDefaultStorage(storage);
  if (!target) return;
  try {
    target.setItem(TRANSCRIPT_LANGUAGE_STORAGE_KEY, normalizeTranscriptLanguage(language));
  } catch {
    // The saved value is a convenience; the default still applies next time.
  }
}
