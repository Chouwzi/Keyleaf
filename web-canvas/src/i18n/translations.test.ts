import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LANGUAGE,
  detectBrowserLanguage,
  LANDING_LANGUAGE_STORAGE_KEY,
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
  it('detects Vietnamese or English from browser navigator preferences and falls back to English', () => {
    expect(DEFAULT_LANGUAGE).toBe('en');
    expect(detectBrowserLanguage({ languages: ['vi-VN', 'en-US'], language: 'en-US' })).toBe('vi');
    expect(detectBrowserLanguage({ languages: ['en-US', 'vi-VN'], language: 'vi-VN' })).toBe('en');
    expect(detectBrowserLanguage({ languages: ['ja-JP', 'vi'], language: 'ja-JP' })).toBe('vi');
    expect(detectBrowserLanguage({ languages: ['fr-FR'], language: 'fr-FR' })).toBe('en');
    expect(detectBrowserLanguage({ language: 'vi_VN' })).toBe('vi');
    expect(detectBrowserLanguage(null)).toBe('en');
  });

  it('prefers stored app language, then shared landing language, then browser language', () => {
    const viNav = { languages: ['vi-VN'], language: 'vi-VN' };
    const enNav = { languages: ['en-US'], language: 'en-US' };

    expect(readStoredLanguage(memoryStorage(), viNav)).toBe('vi');
    expect(readStoredLanguage(memoryStorage(), enNav)).toBe('en');
    expect(
      readStoredLanguage(memoryStorage({ [LANDING_LANGUAGE_STORAGE_KEY]: 'vi' }), enNav),
    ).toBe('vi');
    expect(
      readStoredLanguage(
        memoryStorage({
          [LANGUAGE_STORAGE_KEY]: 'en',
          [LANDING_LANGUAGE_STORAGE_KEY]: 'vi',
        }),
        viNav,
      ),
    ).toBe('en');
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

  it('persists the chosen language to both app and landing keys and ignores invalid stored values', () => {
    const storage = memoryStorage();
    writeStoredLanguage('vi', storage);
    expect(storage.getItem(LANGUAGE_STORAGE_KEY)).toBe('vi');
    expect(storage.getItem(LANDING_LANGUAGE_STORAGE_KEY)).toBe('vi');
    expect(readStoredLanguage(storage, { language: 'en-US' })).toBe('vi');
    expect(readStoredLanguage(memoryStorage({ [LANGUAGE_STORAGE_KEY]: 'fr' }), { language: 'en-US' })).toBe('en');
  });
});
