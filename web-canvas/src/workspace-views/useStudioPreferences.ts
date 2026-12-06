import { useCallback, useState } from 'react';
import {
  DEFAULT_NOTE_PREFERENCES,
  type CapturePace,
  type FinalReviewDepth,
  type NoteSummaryStyle,
} from '../shared/noteFormatting';
import type { SelectOption } from '../ui-primitives';

export type { CapturePace, FinalReviewDepth, NoteSummaryStyle };

export const NOTE_STYLE_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: 'auto', label: 'Auto (Smart fit)' },
  { value: 'study', label: 'Study guide' },
  { value: 'meeting', label: 'Decisions & actions' },
  { value: 'concise', label: 'Executive brief' },
  { value: 'custom', label: 'Custom instructions' },
];

export interface StudioPreferences {
  micSensitivity: number;
  noiseSuppression: boolean;
  capturePace: CapturePace;
  autoRecordMeetings: boolean;
  saveLocalAudioBackup: boolean;
  summaryStyle: NoteSummaryStyle;
  customSummaryPrompt: string;
  finalReviewDepth: FinalReviewDepth;
}

export const DEFAULT_STUDIO_PREFERENCES: StudioPreferences = {
  micSensitivity: 75,
  noiseSuppression: true,
  capturePace: DEFAULT_NOTE_PREFERENCES.capturePace ?? 'balanced',
  autoRecordMeetings: true,
  saveLocalAudioBackup: false,
  summaryStyle: DEFAULT_NOTE_PREFERENCES.summaryStyle,
  customSummaryPrompt: DEFAULT_NOTE_PREFERENCES.customSummaryPrompt,
  finalReviewDepth: DEFAULT_NOTE_PREFERENCES.finalReviewDepth,
};

export const STUDIO_PREFERENCES_STORAGE_KEY = 'keyleaf_studio_preferences_v1';
export const LEGACY_STUDIO_PREFERENCES_STORAGE_KEY = 'voicenote_studio_preferences_v1';
const STORAGE_KEY = STUDIO_PREFERENCES_STORAGE_KEY;
const VALID_STYLES: ReadonlySet<string> = new Set(['auto', 'study', 'meeting', 'concise', 'custom']);
const VALID_DEPTHS: ReadonlySet<string> = new Set(['thorough', 'standard', 'off']);
const VALID_PACES: ReadonlySet<string> = new Set(['balanced', 'fast']);

function readStoredPreferences(): StudioPreferences {
  if (typeof window === 'undefined') {
    return DEFAULT_STUDIO_PREFERENCES;
  }
  try {
    let raw = window.localStorage.getItem(STORAGE_KEY);
    let fromLegacy = false;
    if (!raw) {
      raw = window.localStorage.getItem(LEGACY_STUDIO_PREFERENCES_STORAGE_KEY);
      fromLegacy = Boolean(raw);
    }
    if (!raw) return DEFAULT_STUDIO_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<StudioPreferences>;
    if (fromLegacy) {
      try {
        window.localStorage.setItem(STORAGE_KEY, raw);
        window.localStorage.removeItem(LEGACY_STUDIO_PREFERENCES_STORAGE_KEY);
      } catch {
        // Ignore storage quota errors in restricted webviews
      }
    }
    const rawMic =
      typeof parsed.micSensitivity === 'number' && Number.isFinite(parsed.micSensitivity)
        ? Math.min(100, Math.max(0, Math.round(parsed.micSensitivity)))
        : DEFAULT_STUDIO_PREFERENCES.micSensitivity;
    return {
      micSensitivity: rawMic,
      noiseSuppression:
        typeof parsed.noiseSuppression === 'boolean'
          ? parsed.noiseSuppression
          : DEFAULT_STUDIO_PREFERENCES.noiseSuppression,
      capturePace: VALID_PACES.has(String(parsed.capturePace))
        ? (parsed.capturePace as CapturePace)
        : DEFAULT_STUDIO_PREFERENCES.capturePace,
      autoRecordMeetings:
        typeof parsed.autoRecordMeetings === 'boolean'
          ? parsed.autoRecordMeetings
          : DEFAULT_STUDIO_PREFERENCES.autoRecordMeetings,
      saveLocalAudioBackup:
        typeof parsed.saveLocalAudioBackup === 'boolean'
          ? parsed.saveLocalAudioBackup
          : DEFAULT_STUDIO_PREFERENCES.saveLocalAudioBackup,
      summaryStyle: VALID_STYLES.has(String(parsed.summaryStyle))
        ? (parsed.summaryStyle as NoteSummaryStyle)
        : DEFAULT_STUDIO_PREFERENCES.summaryStyle,
      customSummaryPrompt:
        typeof parsed.customSummaryPrompt === 'string'
          ? parsed.customSummaryPrompt.slice(0, 600)
          : DEFAULT_STUDIO_PREFERENCES.customSummaryPrompt,
      finalReviewDepth: VALID_DEPTHS.has(String(parsed.finalReviewDepth))
        ? (parsed.finalReviewDepth as FinalReviewDepth)
        : DEFAULT_STUDIO_PREFERENCES.finalReviewDepth,
    };
  } catch {
    return DEFAULT_STUDIO_PREFERENCES;
  }
}

export function useStudioPreferences(): {
  preferences: StudioPreferences;
  savePreferences: (next: StudioPreferences) => void;
} {
  const [preferences, setPreferences] = useState<StudioPreferences>(() => readStoredPreferences());

  const savePreferences = useCallback((next: StudioPreferences) => {
    const normalized: StudioPreferences = {
      micSensitivity: Math.min(100, Math.max(0, Math.round(next.micSensitivity))),
      noiseSuppression: Boolean(next.noiseSuppression),
      capturePace: VALID_PACES.has(String(next.capturePace))
        ? next.capturePace
        : DEFAULT_STUDIO_PREFERENCES.capturePace,
      autoRecordMeetings: Boolean(next.autoRecordMeetings),
      saveLocalAudioBackup: Boolean(next.saveLocalAudioBackup),
      summaryStyle: VALID_STYLES.has(String(next.summaryStyle))
        ? next.summaryStyle
        : DEFAULT_STUDIO_PREFERENCES.summaryStyle,
      customSummaryPrompt: String(next.customSummaryPrompt ?? '').slice(0, 600),
      finalReviewDepth: VALID_DEPTHS.has(String(next.finalReviewDepth))
        ? next.finalReviewDepth
        : DEFAULT_STUDIO_PREFERENCES.finalReviewDepth,
    };
    setPreferences(normalized);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
        window.localStorage.removeItem(LEGACY_STUDIO_PREFERENCES_STORAGE_KEY);
      } catch {
        // Ignore storage quota errors in restricted webviews
      }
    }
  }, []);

  return { preferences, savePreferences };
}
