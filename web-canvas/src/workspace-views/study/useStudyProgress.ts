import { useCallback, useMemo, useState } from 'react';
import {
  isReviewDue,
  nextReviewIntervalDays,
  type StudyReviewGrade,
} from '../../shared/study/studyModel';

export const STUDY_PROGRESS_STORAGE_KEY = 'keyleaf_study_progress_v1';

const DAY_MS = 86_400_000;
const MAX_TRACKED_CARDS = 2_000;

export interface CardReviewState {
  /** Times the card has been reviewed well enough to schedule again. */
  repetitions: number;
  /** Epoch ms of the next scheduled review. */
  nextReviewAt: number;
  lastGrade: StudyReviewGrade;
}

export type StudyProgress = Record<string, CardReviewState>;

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Keys that would rewrite the prototype chain instead of storing a card. */
const UNSAFE_PROGRESS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isValidGrade(value: unknown): value is StudyReviewGrade {
  return value === 'again' || value === 'hard' || value === 'good' || value === 'easy';
}

export function normalizeStudyProgress(raw: unknown): StudyProgress {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  // A prototype-free object keeps a stored `__proto__` key from rewriting the
  // prototype of the returned map when the value comes from edited storage.
  const out: StudyProgress = Object.create(null) as StudyProgress;
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_TRACKED_CARDS) break;
    const cardId = String(key).replace(CONTROL_AND_BIDI_RE, '').trim();
    if (!cardId || cardId.length > 128) continue;
    if (UNSAFE_PROGRESS_KEYS.has(cardId)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Partial<CardReviewState>;
    if (!isValidGrade(entry.lastGrade)) continue;
    const repetitions =
      typeof entry.repetitions === 'number' && Number.isFinite(entry.repetitions)
        ? Math.max(0, Math.min(50, Math.floor(entry.repetitions)))
        : 0;
    const nextReviewAt =
      typeof entry.nextReviewAt === 'number' && Number.isFinite(entry.nextReviewAt)
        ? Math.max(0, Math.floor(entry.nextReviewAt))
        : 0;
    out[cardId] = { repetitions, nextReviewAt, lastGrade: entry.lastGrade };
    count += 1;
  }
  return out;
}

function resolveStorage(explicit?: Storage | null): Storage | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    return null;
  }
  return null;
}

export function readStudyProgress(storage?: Storage | null): StudyProgress {
  const target = resolveStorage(storage);
  if (!target) return {};
  try {
    const raw = target.getItem(STUDY_PROGRESS_STORAGE_KEY);
    if (!raw) return {};
    return normalizeStudyProgress(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeStudyProgress(
  progress: StudyProgress,
  storage?: Storage | null,
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(STUDY_PROGRESS_STORAGE_KEY, JSON.stringify(progress));
  } catch {
    // Ignore restricted storage environments
  }
}

/**
 * Tracks when each card should next be reviewed. Kept in its own hook so the
 * review screens stay presentational and the schedule survives a reload.
 */
export function useStudyProgress() {
  const [progress, setProgress] = useState<StudyProgress>(() => readStudyProgress());

  const grade = useCallback((cardId: string, value: StudyReviewGrade, now = Date.now()) => {
    setProgress((previous) => {
      const current = previous[cardId];
      // The interval is derived from the repetitions *before* this review, so
      // the first "good" waits 2 days rather than 4.
      const days = nextReviewIntervalDays(value, current?.repetitions ?? 0);
      const repetitions =
        value === 'again' ? 0 : Math.min(50, (current?.repetitions ?? 0) + 1);
      const next: StudyProgress = {
        ...previous,
        [cardId]: {
          repetitions,
          nextReviewAt: now + days * DAY_MS,
          lastGrade: value,
        },
      };
      writeStudyProgress(next);
      return next;
    });
  }, []);

  const reset = useCallback((cardId?: string) => {
    setProgress((previous) => {
      const next = { ...previous };
      if (cardId) {
        delete next[cardId];
      } else {
        for (const key of Object.keys(next)) delete next[key];
      }
      writeStudyProgress(next);
      return next;
    });
  }, []);

  const dueIds = useMemo(() => {
    const now = Date.now();
    const ids = new Set<string>();
    for (const [cardId, state] of Object.entries(progress)) {
      if (isReviewDue(state.nextReviewAt, now)) ids.add(cardId);
    }
    return ids;
  }, [progress]);

  return { progress, grade, reset, dueIds };
}
