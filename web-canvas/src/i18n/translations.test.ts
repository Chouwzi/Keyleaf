import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LANGUAGE,
  LANGUAGE_STORAGE_KEY,
  readStoredLanguage,
  translate,
  TRANSLATIONS,
  writeStoredLanguage,
} from './translations';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe('i18n translations', () => {
  it('defaults to English so existing UI copy stays stable until the user picks a language', () => {
    expect(DEFAULT_LANGUAGE).toBe('en');
    expect(readStoredLanguage(memoryStorage())).toBe('en');
  });

  it('keeps the same keys in Vietnamese and English with no empty values', () => {
    expect(Object.keys(TRANSLATIONS.vi).sort()).toEqual(Object.keys(TRANSLATIONS.en).sort());
    for (const language of ['vi', 'en'] as const) {
      for (const value of Object.values(TRANSLATIONS[language])) {
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('translates and interpolates params without leaking prototype properties', () => {
    expect(translate('vi', 'settings.title')).toBe('Cài đặt');
    expect(translate('en', 'settings.title')).toBe('Settings');
    expect(translate('vi', 'settings.connected', { seconds: '1.2' })).toBe('Đã kết nối (1.2s)');
    expect(translate('en', 'settings.connected', { seconds: '1.2' })).toBe('Connected (1.2s)');
    // Prototype keys like toString/constructor must never substitute into placeholders
    expect(translate('en', 'settings.connected', {} as Record<string, string>)).toBe('Connected ({seconds}s)');
  });

  it('persists the chosen language and ignores invalid stored values', () => {
    const storage = memoryStorage();
    writeStoredLanguage('en', storage);
    expect(readStoredLanguage(storage)).toBe('en');
    expect(readStoredLanguage(memoryStorage({ [LANGUAGE_STORAGE_KEY]: 'fr' }))).toBe('en');
  });
});
