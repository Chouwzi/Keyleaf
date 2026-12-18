import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

interface UxRulesSpec {
  bannedJargon: ReadonlyArray<{ term: string; source: string; flags: string }>;
  bannedEmoji: { source: string; flags: string };
}

const UX_RULES_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../contracts/lexicon/ux-rules.json',
);

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe('i18n translations', () => {
  it('detects Vietnamese or English from browser navigator preferences and handles edge cases safely', () => {
    expect(DEFAULT_LANGUAGE).toBe('en');
    expect(detectBrowserLanguage({ languages: ['vi-VN', 'en-US'], language: 'en-US' })).toBe('vi');
    expect(detectBrowserLanguage({ languages: ['en-US', 'vi-VN'], language: 'vi-VN' })).toBe('en');
    expect(detectBrowserLanguage({ languages: ['ja-JP', 'vi'], language: 'ja-JP' })).toBe('vi');
    expect(detectBrowserLanguage({ languages: ['fr-FR'], language: 'fr-FR' })).toBe('en');
    expect(detectBrowserLanguage({ language: 'vi_VN' })).toBe('vi');
    expect(detectBrowserLanguage({ languages: [], language: 'vi-VN' })).toBe('vi');
    // Lookalike prefixes must never false-match, and malformed entries must be ignored
    expect(
      detectBrowserLanguage({
        languages: ['', '  ', 'vie', 'english', ' VI-vn '] as unknown as readonly string[],
        language: 'en-US',
      }),
    ).toBe('vi');
    expect(detectBrowserLanguage({ languages: ['vie', 'fr-FR'], language: 'vie' })).toBe('en');
    // Without window (Node SSR), detectBrowserLanguage() returns DEFAULT_LANGUAGE rather than host OS locale
    expect(detectBrowserLanguage()).toBe('en');
    expect(detectBrowserLanguage(null)).toBe('en');
  });

  it('prefers stored app language, then shared landing language, then browser language, and survives storage errors', () => {
    const viNav = { languages: ['vi-VN'], language: 'vi-VN' };
    const enNav = { languages: ['en-US'], language: 'en-US' };

    expect(readStoredLanguage(memoryStorage(), viNav)).toBe('vi');
    expect(readStoredLanguage(memoryStorage(), enNav)).toBe('en');
    expect(
      readStoredLanguage(memoryStorage({ [LANDING_LANGUAGE_STORAGE_KEY]: 'vi' }), enNav),
    ).toBe('vi');
    expect(
      readStoredLanguage(memoryStorage({ [LANDING_LANGUAGE_STORAGE_KEY]: 'de' }), viNav),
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

    const throwingStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readStoredLanguage(throwingStorage, viNav)).toBe('vi');
    expect(() => writeStoredLanguage('vi', throwingStorage)).not.toThrow();
  });

  it('keeps the same keys in Vietnamese and English with no empty values and zero UX lexicon violations', () => {
    expect(Object.keys(TRANSLATIONS.vi).sort()).toEqual(Object.keys(TRANSLATIONS.en).sort());

    const uxRules = JSON.parse(fs.readFileSync(UX_RULES_PATH, 'utf8')) as UxRulesSpec;
    const emojiRe = new RegExp(
      uxRules.bannedEmoji.source,
      uxRules.bannedEmoji.flags.replace(/g/g, ''),
    );
    const jargonMatchers = uxRules.bannedJargon.map((rule) => ({
      term: rule.term,
      regex: new RegExp(rule.source, rule.flags.replace(/g/g, '')),
    }));

    for (const language of ['vi', 'en'] as const) {
      for (const [key, value] of Object.entries(TRANSLATIONS[language])) {
        expect(value.trim().length, `${language}.${key} must be non-empty`).toBeGreaterThan(0);
        expect(emojiRe.test(value), `${language}.${key} must not contain emojis`).toBe(false);
        expect(value, `${language}.${key} must not contain em-dash`).not.toContain('—');
        expect(value, `${language}.${key} must not contain legacy brand name`).not.toMatch(
          /\bVoiceNote\b/i,
        );
        for (const matcher of jargonMatchers) {
          expect(
            matcher.regex.test(value),
            `${language}.${key} contains banned jargon "${matcher.term}"`,
          ).toBe(false);
        }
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
