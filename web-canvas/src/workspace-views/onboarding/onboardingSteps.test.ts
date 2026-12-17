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
import { computeSpotlightLayout } from './useTargetGeometry';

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
    expect(
      readOnboardingRecord(
        memoryStorage({
          [ONBOARDING_STORAGE_KEY]: JSON.stringify({ version: 1, status: 'completed', updatedAt: -1 }),
        }),
      ),
    ).toBeNull();
    expect(
      readOnboardingRecord(
        memoryStorage({
          [ONBOARDING_STORAGE_KEY]: JSON.stringify({
            version: 1,
            status: 'completed',
            updatedAt: 100,
            padding: 'x'.repeat(1200),
          }),
        }),
      ),
    ).toBeNull();
    expect(
      readOnboardingRecord(
        memoryStorage({
          [ONBOARDING_STORAGE_KEY]: '{"__proto__":{"version":1,"status":"completed","updatedAt":1}}',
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

describe('computeSpotlightLayout', () => {
  const desktopViewport = { width: 1280, height: 800 };
  const desktopCard = { width: 308, height: 168 };

  it('pads cutout by 8px, clamps within viewport bounds, and computes concentric radius', () => {
    const centered = computeSpotlightLayout({
      targetRect: { x: 200, y: 100, width: 140, height: 44 },
      targetRadiusPx: 14,
      cardSize: desktopCard,
      viewport: desktopViewport,
      isCompact: false,
    });
    expect(centered.cutout).toEqual({
      x: 192,
      y: 92,
      width: 156,
      height: 60,
      radius: 20,
    });

    const nearCornerAndSmallRadius = computeSpotlightLayout({
      targetRect: { x: 2, y: 3, width: 80, height: 44 },
      targetRadiusPx: 4,
      cardSize: desktopCard,
      viewport: desktopViewport,
      isCompact: false,
    });
    expect(nearCornerAndSmallRadius.cutout).toEqual({
      x: 0,
      y: 0,
      width: 90,
      height: 55,
      radius: 16,
    });

    const pillTargetAtRightEdge = computeSpotlightLayout({
      targetRect: { x: 1220, y: 760, width: 60, height: 40 },
      targetRadiusPx: 999,
      cardSize: desktopCard,
      viewport: desktopViewport,
      isCompact: false,
    });
    expect(pillTargetAtRightEdge.cutout).toEqual({
      x: 1212,
      y: 752,
      width: 68,
      height: 48,
      radius: 30,
    });
  });

  it('chooses bottom -> top -> right -> left placement on Desktop and clamps card and beak cleanly', () => {
    // Near top-left -> chooses bottom with 14px gap, clamps cardLeft to 12px margin
    const topLeft = computeSpotlightLayout({
      targetRect: { x: 16, y: 20, width: 88, height: 44 },
      targetRadiusPx: 12,
      cardSize: desktopCard,
      viewport: desktopViewport,
      isCompact: false,
    });
    expect(topLeft.placement).toBe('bottom');
    expect(topLeft.cardTop).toBe(topLeft.cutout.y + topLeft.cutout.height + 14);
    expect(topLeft.cardLeft).toBe(12);
    expect(topLeft.beakOffset).toBeGreaterThanOrEqual(22);
    expect(topLeft.beakOffset).toBeLessThanOrEqual(desktopCard.width - 22);

    // Near top-right -> chooses bottom, clamps cardLeft to viewport.width - 12 - cardWidth
    const topRight = computeSpotlightLayout({
      targetRect: { x: 1220, y: 20, width: 44, height: 44 },
      targetRadiusPx: 12,
      cardSize: desktopCard,
      viewport: desktopViewport,
      isCompact: false,
    });
    expect(topRight.placement).toBe('bottom');
    expect(topRight.cardLeft).toBe(desktopViewport.width - 12 - desktopCard.width);
    expect(topRight.beakOffset).toBeGreaterThanOrEqual(22);
    expect(topRight.beakOffset).toBeLessThanOrEqual(desktopCard.width - 22);

    // Near bottom -> flips to top
    const nearBottom = computeSpotlightLayout({
      targetRect: { x: 560, y: 720, width: 160, height: 48 },
      targetRadiusPx: 12,
      cardSize: desktopCard,
      viewport: desktopViewport,
      isCompact: false,
    });
    expect(nearBottom.placement).toBe('top');
    expect(nearBottom.cardTop).toBe(nearBottom.cutout.y - 14 - desktopCard.height);
    expect(nearBottom.beakOffset).toBeGreaterThanOrEqual(22);
    expect(nearBottom.beakOffset).toBeLessThanOrEqual(desktopCard.width - 22);

    // Full-height left target -> flips to right
    const fullHeightLeft = computeSpotlightLayout({
      targetRect: { x: 20, y: 30, width: 140, height: 740 },
      targetRadiusPx: 12,
      cardSize: desktopCard,
      viewport: desktopViewport,
      isCompact: false,
    });
    expect(fullHeightLeft.placement).toBe('right');
    expect(fullHeightLeft.cardLeft).toBe(fullHeightLeft.cutout.x + fullHeightLeft.cutout.width + 14);
    expect(fullHeightLeft.beakOffset).toBeGreaterThanOrEqual(22);
    expect(fullHeightLeft.beakOffset).toBeLessThanOrEqual(desktopCard.height - 22);

    // Full-height right target -> flips to left
    const fullHeightRight = computeSpotlightLayout({
      targetRect: { x: 1120, y: 30, width: 140, height: 740 },
      targetRadiusPx: 12,
      cardSize: desktopCard,
      viewport: desktopViewport,
      isCompact: false,
    });
    expect(fullHeightRight.placement).toBe('left');
    expect(fullHeightRight.cardLeft).toBe(fullHeightRight.cutout.x - 14 - desktopCard.width);
    expect(fullHeightRight.beakOffset).toBeGreaterThanOrEqual(22);
    expect(fullHeightRight.beakOffset).toBeLessThanOrEqual(desktopCard.height - 22);
  });

  it('solves compact mobile bottom collision by docking top when target enters bottom 210px zone', () => {
    const mobileViewport = { width: 390, height: 844 };
    const mobileCard = { width: 366, height: 176 };

    const middleTarget = computeSpotlightLayout({
      targetRect: { x: 120, y: 200, width: 150, height: 44 },
      targetRadiusPx: 12,
      cardSize: mobileCard,
      viewport: mobileViewport,
      isCompact: true,
    });
    expect(middleTarget.mobileDock).toBe('bottom');
    expect(middleTarget.cardLeft).toBeGreaterThanOrEqual(12);
    expect(middleTarget.cardLeft + mobileCard.width).toBeLessThanOrEqual(mobileViewport.width - 12);

    const recorderPillTarget = computeSpotlightLayout({
      targetRect: { x: 140, y: 740, width: 110, height: 56 },
      targetRadiusPx: 28,
      cardSize: mobileCard,
      viewport: mobileViewport,
      isCompact: true,
    });
    expect(recorderPillTarget.mobileDock).toBe('top');
    expect(recorderPillTarget.cutout.radius).toBe(30);
    expect(recorderPillTarget.cardTop).toBeLessThan(recorderPillTarget.cutout.y);
  });
});
