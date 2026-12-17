import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { I18nContext, type I18nValue } from './i18nContext';
import {
  isLanguage,
  LANDING_LANGUAGE_STORAGE_KEY,
  LANGUAGE_STORAGE_KEY,
  readStoredLanguage,
  translate,
  writeStoredLanguage,
  type Language,
} from './translations';

export function I18nProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<Language>(() => readStoredLanguage());

  const setLanguage = useCallback((next: Language) => {
    setLanguageState(next);
    writeStoredLanguage(next);
  }, []);

  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) {
        return;
      }
      if (event.key !== LANGUAGE_STORAGE_KEY && event.key !== LANDING_LANGUAGE_STORAGE_KEY) {
        return;
      }
      if (isLanguage(event.newValue)) {
        setLanguageState(event.newValue);
        if (event.key === LANDING_LANGUAGE_STORAGE_KEY) {
          try {
            if (window.localStorage.getItem(LANGUAGE_STORAGE_KEY) !== event.newValue) {
              window.localStorage.setItem(LANGUAGE_STORAGE_KEY, event.newValue);
            }
          } catch {
            // Storage can be restricted in private browsing.
          }
        }
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  const value = useMemo<I18nValue>(
    () => ({
      language,
      setLanguage,
      t: (key, params) => translate(language, key, params),
    }),
    [language, setLanguage],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
