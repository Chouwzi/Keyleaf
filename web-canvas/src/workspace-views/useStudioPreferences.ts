import { useCallback } from 'react';
import {
  DEFAULT_STUDIO_PREFERENCES,
  normalizeStudioPreferences,
  useVaultFacet,
  type CapturePace,
  type FinalReviewDepth,
  type NoteSummaryStyle,
  type StudioPreferences,
} from '../bridge-client';
import type { TranslationKey } from '../i18n';
import type { SelectOption } from '../ui-primitives';

export {
  DEFAULT_STUDIO_PREFERENCES,
  type CapturePace,
  type FinalReviewDepth,
  type NoteSummaryStyle,
  type StudioPreferences,
};

export const STUDIO_PREFERENCES_STORAGE_KEY = 'keyleaf_studio_preferences_v1';
export const LEGACY_STUDIO_PREFERENCES_STORAGE_KEY = 'voicenote_studio_preferences_v1';

export const NOTE_STYLE_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: 'auto', label: 'Auto', description: 'Adapts structure naturally to the talk' },
  {
    value: 'study',
    label: 'Study Guide',
    description: 'Deep concepts, formulas, examples & quick review',
  },
  {
    value: 'meeting',
    label: 'Meeting Notes',
    description: 'Decisions, action items & open questions',
  },
  {
    value: 'concise',
    label: 'Key Brief',
    description: 'Conclusion first, key takeaways & next steps',
  },
  { value: 'custom', label: 'Custom', description: 'Follow your own note instructions' },
];

export function buildLocalizedNoteStyleOptions(
  t: (key: TranslationKey) => string,
): SelectOption[] {
  return [
    {
      value: 'auto',
      label: t('settings.noteStyleAuto'),
      description: t('settings.noteStyleAutoDesc'),
    },
    {
      value: 'study',
      label: t('settings.noteStyleStudy'),
      description: t('settings.noteStyleStudyDesc'),
    },
    {
      value: 'meeting',
      label: t('settings.noteStyleMeeting'),
      description: t('settings.noteStyleMeetingDesc'),
    },
    {
      value: 'concise',
      label: t('settings.noteStyleConcise'),
      description: t('settings.noteStyleConciseDesc'),
    },
    {
      value: 'custom',
      label: t('settings.noteStyleCustom'),
      description: t('settings.noteStyleCustomDesc'),
    },
  ];
}

export function getLocalizedNoteStyleDescription(
  t: (key: TranslationKey) => string,
  style: NoteSummaryStyle,
): string {
  switch (style) {
    case 'study':
      return t('settings.noteStyleStudyDesc');
    case 'meeting':
      return t('settings.noteStyleMeetingDesc');
    case 'concise':
      return t('settings.noteStyleConciseDesc');
    case 'custom':
      return t('settings.noteStyleCustomDesc');
    case 'auto':
    default:
      return t('settings.noteStyleAutoDesc');
  }
}

export function useStudioPreferences(): {
  preferences: StudioPreferences;
  savePreferences: (next: StudioPreferences) => void;
} {
  const vault = useVaultFacet();

  const savePreferences = useCallback(
    (next: StudioPreferences) => {
      const normalized = normalizeStudioPreferences(next, DEFAULT_STUDIO_PREFERENCES);
      void vault.updatePreferences(normalized);
    },
    [vault],
  );

  return {
    preferences: vault.state.preferences,
    savePreferences,
  };
}
