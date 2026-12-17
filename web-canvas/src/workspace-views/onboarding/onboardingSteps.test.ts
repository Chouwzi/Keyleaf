import { describe, expect, it } from 'vitest';
import uxRulesJson from '../../../../contracts/lexicon/ux-rules.json';
import { translate, type TranslationKey } from '../../i18n';
import {
  ONBOARDING_STORAGE_KEY,
  hasOnboardingQueryOverride,
  readOnboardingRecord,
  writeOnboardingRecord,
} from './onboardingStorage';
import {
  ONBOARDING_STEPS,
  getOnboardingStepByIndex,
  getStepBodyKey,
} from './onboardingSteps';

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

const ONBOARDING_TRANSLATION_KEYS: readonly TranslationKey[] = [
  'settings.replayGuide',
  'settings.replayGuideDesc',
  'settings.replayGuideAction',
  'onboarding.inviteAria',
  'onboarding.inviteTitle',
  'onboarding.inviteDesc',
  'onboarding.inviteStart',
  'onboarding.regionAria',
  'onboarding.practiceBadge',
  'onboarding.stepCounter',
  'onboarding.skipAll',
  'onboarding.closeAria',
  'onboarding.skipStep',
  'onboarding.nextStep',
  'onboarding.doneAction',
  'onboarding.cuePointer',
  'onboarding.cueTouch',
  'onboarding.step1Title',
  'onboarding.step1BodyPointer',
  'onboarding.step1BodyTouch',
  'onboarding.step2Title',
  'onboarding.step2BodyPointer',
  'onboarding.step2BodyTouch',
  'onboarding.step3Title',
  'onboarding.step3BodyPointer',
  'onboarding.step3BodyTouch',
  'onboarding.step4Title',
  'onboarding.step4BodyPointer',
  'onboarding.step4BodyTouch',
  'onboarding.practiceCourseTitle',
  'onboarding.practiceLectureTitle',
  'onboarding.practiceMockRecording',
  'onboarding.practiceNoteHeading',
  'onboarding.practiceNoteBody',
  'onboarding.practiceAiQuestion',
  'onboarding.practiceAiAnswer',
];

const BANNED_JARGON_RULES = uxRulesJson.bannedJargon.map((entry) => ({
  term: entry.term,
  pattern: new RegExp(entry.source, entry.flags.replace(/g/g, '')),
}));

const EMOJI_REGEX = new RegExp(
  uxRulesJson.bannedEmoji.source,
  uxRulesJson.bannedEmoji.flags.replace(/g/g, ''),
);

describe('onboardingStorage & onboardingSteps', () => {
  it('reads null on empty, corrupt JSON, wrong version, invalid updatedAt, null storage, or throwing storage', () => {
    expect(readOnboardingRecord(memoryStorage())).toBeNull();
    expect(readOnboardingRecord(null)).toBeNull();
    expect(readOnboardingRecord(memoryStorage({ [ONBOARDING_STORAGE_KEY]: '{bad' }))).toBeNull();
    expect(readOnboardingRecord(memoryStorage({ [ONBOARDING_STORAGE_KEY]: 'null' }))).toBeNull();
    expect(readOnboardingRecord(memoryStorage({ [ONBOARDING_STORAGE_KEY]: '[]' }))).toBeNull();
    expect(
      readOnboardingRecord(
        memoryStorage({
          [ONBOARDING_STORAGE_KEY]: JSON.stringify({ version: 2, status: 'completed', updatedAt: 1 }),
        }),
      ),
    ).toBeNull();
    expect(
      readOnboardingRecord(
        memoryStorage({
          [ONBOARDING_STORAGE_KEY]: JSON.stringify({ version: 1, status: 'unknown', updatedAt: 1 }),
        }),
      ),
    ).toBeNull();
    expect(
      readOnboardingRecord(
        memoryStorage({
          [ONBOARDING_STORAGE_KEY]: JSON.stringify({ version: 1, status: 'completed', updatedAt: 'now' }),
        }),
      ),
    ).toBeNull();

    const throwingStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readOnboardingRecord(throwingStorage)).toBeNull();
    expect(() => writeOnboardingRecord('dismissed', throwingStorage, 1234)).not.toThrow();
    expect(writeOnboardingRecord('dismissed', throwingStorage, 1234)).toEqual({
      version: 1,
      status: 'dismissed',
      updatedAt: 1234,
    });
    expect(writeOnboardingRecord('completed', null, 5678)).toEqual({
      version: 1,
      status: 'completed',
      updatedAt: 5678,
    });
  });

  it('persists and restores valid completed/dismissed records and checks ?onboarding=1', () => {
    const store = memoryStorage();
    const writtenCompleted = writeOnboardingRecord('completed', store, 999);
    expect(writtenCompleted).toEqual({ version: 1, status: 'completed', updatedAt: 999 });
    expect(readOnboardingRecord(store)).toEqual(writtenCompleted);

    const writtenDismissed = writeOnboardingRecord('dismissed', store, 1005);
    expect(writtenDismissed).toEqual({ version: 1, status: 'dismissed', updatedAt: 1005 });
    expect(readOnboardingRecord(store)).toEqual(writtenDismissed);

    expect(hasOnboardingQueryOverride('?onboarding=1')).toBe(true);
    expect(hasOnboardingQueryOverride('?foo=bar&onboarding=1')).toBe(true);
    expect(hasOnboardingQueryOverride('?onboarding=0')).toBe(false);
    expect(hasOnboardingQueryOverride('?onboarding=true')).toBe(false);
    expect(hasOnboardingQueryOverride('')).toBe(false);
  });

  it('defines 4 Flow A steps with pointer/touch copy in both vi and en, zero em-dashes, emojis, or banned jargon', () => {
    expect(ONBOARDING_STEPS.map((s) => s.id)).toEqual([
      'create-course',
      'start-lecture',
      'studio-ai',
      'open-settings',
    ]);
    expect(getOnboardingStepByIndex(-5).id).toBe('create-course');
    expect(getOnboardingStepByIndex(0).targetId).toBe('practice-create-course');
    expect(getOnboardingStepByIndex(1).targetId).toBe('practice-start-lecture');
    expect(getOnboardingStepByIndex(2).targetId).toBe('practice-studio-ai');
    expect(getOnboardingStepByIndex(3).targetId).toBe('practice-open-settings');
    expect(getOnboardingStepByIndex(99).id).toBe('open-settings');

    for (const step of ONBOARDING_STEPS) {
      const pointerKey = getStepBodyKey(step, false);
      const touchKey = getStepBodyKey(step, true);
      expect(pointerKey).not.toBe(touchKey);
      for (const lang of ['vi', 'en'] as const) {
        const title = translate(lang, step.titleKey);
        const pointerBody = translate(lang, pointerKey);
        const touchBody = translate(lang, touchKey);
        expect(title.trim().length).toBeGreaterThan(0);
        expect(pointerBody).not.toContain('—');
        expect(touchBody).not.toContain('—');
      }
      expect(translate('vi', pointerKey)).toMatch(/^Nhấn/);
      expect(translate('vi', touchKey)).toMatch(/^Chạm/);
      expect(translate('en', pointerKey)).toMatch(/^Click/);
      expect(translate('en', touchKey)).toMatch(/^Tap/);
    }

    for (const key of ONBOARDING_TRANSLATION_KEYS) {
      for (const lang of ['vi', 'en'] as const) {
        const value = translate(lang, key);
        expect(value.trim().length, `Empty value for ${lang}:${key}`).toBeGreaterThan(0);
        expect(value, `Em-dash in ${lang}:${key}`).not.toContain('—');
        expect(EMOJI_REGEX.test(value), `Emoji in ${lang}:${key}`).toBe(false);
        for (const rule of BANNED_JARGON_RULES) {
          expect(
            rule.pattern.test(value),
            `Banned jargon "${rule.term}" in ${lang}:${key}: "${value}"`,
          ).toBe(false);
        }
      }
    }
  });
});
