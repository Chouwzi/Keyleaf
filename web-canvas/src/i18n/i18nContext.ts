import { createContext, useContext } from 'react';
import { translate, type Language, type TranslationKey } from './translations';

export type I18nValue = Readonly<{
  language: Language;
  setLanguage: (language: Language) => void;
  t: (key: TranslationKey, params?: Readonly<Record<string, string | number>>) => string;
}>;

/**
 * Without a provider (isolated component tests, storybooks) components fall back to English
 * so they keep rendering their default copy. The app itself mounts I18nProvider,
 * which also defaults to English until the user selects Vietnamese in Settings.
 */
const FALLBACK_VALUE: I18nValue = {
  language: 'en',
  setLanguage: () => {},
  t: (key, params) => translate('en', key, params),
};

export const I18nContext = createContext<I18nValue>(FALLBACK_VALUE);

export function useI18n(): I18nValue {
  return useContext(I18nContext);
}
