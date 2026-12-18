import type { I18nValue } from '../i18n';
import { translate, type TranslationKey } from '../i18n/translations';

const errorKeys = new Map<string, TranslationKey>();
for (const key of [
  'fileImport.importFailed', 'fileImport.summaryFailed', 'fileImport.badFormat', 'fileImport.badMediaFormat',
  'fileImport.badVideoFormat', 'fileImport.empty', 'fileImport.fileTooLarge', 'fileImport.pdfTooLarge',
  'fileImport.videoTooLarge', 'fileImport.fileUnreadable', 'fileImport.openLocalApp',
  'fileImport.connectGemini', 'fileImport.noAudio', 'fileImport.videoUnreadable',
  'fileImport.extractorUnavailable', 'fileImport.splitVideo', 'fileImport.notReadable',
  'fileImport.busy', 'fileImport.timedOut', 'fileImport.courseMissing', 'fileImport.sessionMissing',
  'fileImport.finishRecording', 'fileImport.geminiDenied', 'fileImport.geminiFileLimit',
  'fileImport.openLocalSummary', 'fileImport.waitForNoteReview',
] as const) {
  errorKeys.set(translate('en', key), key);
}

const alternativeErrors: ReadonlyArray<readonly [string, TranslationKey]> = [
  ['Open the local Keyleaf web app to summarize this file.', 'fileImport.openLocalApp'],
  ['Open the local Keyleaf web app to import this video.', 'fileImport.openLocalApp'],
  ['Open Keyleaf on this computer to import videos.', 'fileImport.openLocalApp'],
  ['This video does not have an audio track.', 'fileImport.noAudio'],
  ['This video has no readable audio.', 'fileImport.noAudio'],
  ['Could not import this video. Please try again.', 'fileImport.importFailed'],
  ['Other files are still being processed. Try again shortly.', 'fileImport.busy'],
  ['Other files are still being summarized. Try again shortly.', 'fileImport.busy'],
  ['Finish recording before summarizing files.', 'fileImport.finishRecording'],
  ['Gemini is busy. Try again later.', 'fileImport.busy'],
  ['Gemini is temporarily unavailable for file summaries. Try again shortly.', 'fileImport.busy'],
  ['Gemini file uploads are temporarily unavailable. Try again shortly.', 'fileImport.busy'],
  ['Gemini has reached its file upload limit. Try again later.', 'fileImport.busy'],
  ['Gemini could not read this file. Try another copy or format.', 'fileImport.notReadable'],
  ['Gemini could not summarize this file. Please try again.', 'fileImport.summaryFailed'],
];
for (const [message, key] of alternativeErrors) errorKeys.set(message, key);

export function localizeFileImportError(
  { language, t }: Pick<I18nValue, 'language' | 't'>,
  message: string,
  fallback: TranslationKey,
): string {
  if (language === 'en') return message || t(fallback);
  const key = errorKeys.get(message);
  if (key) return t(key);
  const retry = /^Gemini has reached its usage limit for file summaries\. Try again in about (\d+) (min|hr)\.$/.exec(message);
  if (retry) {
    const time = t(retry[2] === 'hr' ? 'fileImport.retryHours' : 'fileImport.retryMinutes', { count: retry[1]! });
    return t('fileImport.geminiQuotaRetry', { time });
  }
  if (/^Gemini could not accept this .+ at its current size\.$/.test(message)) {
    return t('fileImport.geminiFileLimit');
  }
  if (/^Gemini could not (?:read|prepare) this .+\. Try another copy\.$/.test(message)) {
    return t('fileImport.notReadable');
  }
  return t(fallback);
}
