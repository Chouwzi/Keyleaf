import { expect, it } from 'vitest';
import { translate, type Language, type TranslationKey } from '../i18n/translations';
import { localizeFileImportError } from './fileImportMessages';

const summaryFallback = 'fileImport.summaryFailed';

function localize(message: string, language: Language) {
  return localizeFileImportError({
    language,
    t: (key: TranslationKey, params) => translate(language, key, params),
  }, message, summaryFallback);
}

it.each([
  ['Open Keyleaf on this computer to summarize files.', 'Mở Keyleaf trên máy này để tóm tắt tệp.'],
  ['Wait until note review finishes before summarizing files.', 'Hãy đợi quá trình rà soát ghi chú hoàn tất trước khi tóm tắt tệp.'],
  ['Gemini has reached its usage limit for file summaries. Try again in about 30 min.',
    'Gemini đã đạt giới hạn sử dụng để tóm tắt tệp. Hãy thử lại sau khoảng 30 phút.'],
  ['Gemini has reached its usage limit for file summaries. Try again in about 2 hr.',
    'Gemini đã đạt giới hạn sử dụng để tóm tắt tệp. Hãy thử lại sau khoảng 2 giờ.'],
])('localizes %s with its original context', (message, expected) => {
  expect(localize(message, 'vi')).toBe(expected);
  expect(localize(message, 'en')).toBe(message);
});

it('uses the localized fallback for an unrecognized server message', () => {
  expect(localize('Unknown file error', 'vi')).toBe(translate('vi', summaryFallback));
});
