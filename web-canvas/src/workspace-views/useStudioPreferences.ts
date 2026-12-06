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
  { value: 'auto', label: 'Auto (Smart fit)' },
  { value: 'study', label: 'Study notes (Key points & Q&A)' },
  { value: 'meeting', label: 'Meeting minutes (Decisions & actions)' },
  { value: 'concise', label: 'Concise bullets' },
  { value: 'custom', label: 'Custom instructions' },
];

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
