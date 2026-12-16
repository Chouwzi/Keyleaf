import { useCallback, useEffect, useState } from 'react';

export type NoteLanguage =
  | 'auto'
  | 'vi'
  | 'en'
  | 'ja'
  | 'ko'
  | 'zh'
  | 'fr'
  | 'de'
  | 'es'
  | 'pt'
  | 'th'
  | 'id';

export interface NoteLanguageOption {
  readonly code: NoteLanguage;
  readonly nativeLabel: string;
  readonly englishName: string;
  readonly quick?: boolean;
}

export const NOTE_LANGUAGE_STORAGE_KEY = 'keyleaf_note_language_v1';

export const NOTE_LANGUAGE_OPTIONS: readonly NoteLanguageOption[] = [
  { code: 'auto', nativeLabel: 'Auto', englishName: 'Auto', quick: true },
  { code: 'vi', nativeLabel: 'Tiếng Việt', englishName: 'Vietnamese', quick: true },
  { code: 'en', nativeLabel: 'English', englishName: 'English', quick: true },
  { code: 'ja', nativeLabel: '日本語', englishName: 'Japanese' },
  { code: 'ko', nativeLabel: '한국어', englishName: 'Korean' },
  { code: 'zh', nativeLabel: '中文', englishName: 'Chinese' },
  { code: 'fr', nativeLabel: 'Français', englishName: 'French' },
  { code: 'de', nativeLabel: 'Deutsch', englishName: 'German' },
  { code: 'es', nativeLabel: 'Español', englishName: 'Spanish' },
  { code: 'pt', nativeLabel: 'Português', englishName: 'Portuguese' },
  { code: 'th', nativeLabel: 'ไทย', englishName: 'Thai' },
  { code: 'id', nativeLabel: 'Bahasa Indonesia', englishName: 'Indonesian' },
];

export const SECONDARY_NOTE_LANGUAGES: readonly NoteLanguageOption[] =
  NOTE_LANGUAGE_OPTIONS.filter((opt) => !opt.quick);

const VALID_NOTE_LANGUAGES: ReadonlySet<string> = new Set(
  NOTE_LANGUAGE_OPTIONS.map((opt) => opt.code),
);

export function isNoteLanguage(value: unknown): value is NoteLanguage {
  return typeof value === 'string' && VALID_NOTE_LANGUAGES.has(value);
}

export function normalizeNoteLanguage(value: unknown): NoteLanguage {
  return isNoteLanguage(value) ? value : 'auto';
}

export function getNoteLanguageOption(code: NoteLanguage): NoteLanguageOption {
  return NOTE_LANGUAGE_OPTIONS.find((opt) => opt.code === code) ?? NOTE_LANGUAGE_OPTIONS[0]!;
}

const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function readStoredNoteLanguage(storage?: Pick<Storage, 'getItem'>): NoteLanguage {
  try {
    const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    const raw = target?.getItem(NOTE_LANGUAGE_STORAGE_KEY);
    return normalizeNoteLanguage(raw);
  } catch {
    return 'auto';
  }
}

export function writeStoredNoteLanguage(
  language: NoteLanguage,
  storage?: Pick<Storage, 'setItem'>,
): void {
  const safe = normalizeNoteLanguage(language);
  try {
    const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    target?.setItem(NOTE_LANGUAGE_STORAGE_KEY, safe);
  } catch {
    // Ignore restricted browser storage errors.
  }
  notifyListeners();
}

export function useNoteLanguage(): readonly [NoteLanguage, (next: NoteLanguage) => void] {
  const [language, setLanguageState] = useState<NoteLanguage>(() => readStoredNoteLanguage());

  useEffect(() => {
    const sync = () => setLanguageState(readStoredNoteLanguage());
    listeners.add(sync);
    const onStorage = (event: StorageEvent) => {
      if (event.key === NOTE_LANGUAGE_STORAGE_KEY) {
        sync();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setLanguage = useCallback((next: NoteLanguage) => {
    const safe = normalizeNoteLanguage(next);
    setLanguageState(safe);
    writeStoredNoteLanguage(safe);
  }, []);

  return [language, setLanguage] as const;
}
