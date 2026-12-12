// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { StudyReviewGrade } from '../../shared/study/studyModel';
import {
  normalizeStudyProgress,
  readStudyProgress,
  STUDY_PROGRESS_STORAGE_KEY,
  useStudyProgress,
  writeStudyProgress,
} from './useStudyProgress';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, val: string) => {
      map.set(key, val);
    },
  };
}

describe('normalizeStudyProgress', () => {
  it('keeps well formed entries and drops broken ones', () => {
    const progress = normalizeStudyProgress({
      card_a: { repetitions: 2, nextReviewAt: 1_000, lastGrade: 'good' },
      card_b: { repetitions: 'nope', nextReviewAt: Number.NaN, lastGrade: 'easy' },
      card_c: { repetitions: 1, nextReviewAt: 5, lastGrade: 'bogus' },
      card_d: 'not an object',
    });
    expect(Object.keys(progress)).toEqual(['card_a', 'card_b']);
    expect(progress.card_b).toMatchObject({ repetitions: 0, nextReviewAt: 0, lastGrade: 'easy' });
  });

  it('ignores non-object payloads and arrays', () => {
    expect(normalizeStudyProgress(null)).toEqual({});
    expect(normalizeStudyProgress([1, 2, 3])).toEqual({});
    expect(normalizeStudyProgress('text')).toEqual({});
  });

  it('strips control and bidi characters from card ids', () => {
    const progress = normalizeStudyProgress({
      'card\u202e_a\u0007': { repetitions: 1, nextReviewAt: 1, lastGrade: 'hard' },
    });
    expect(Object.keys(progress)).toEqual(['card_a']);
  });

  it('refuses keys that would rewrite the prototype chain', () => {
    // JSON.parse creates a real own `__proto__` key, which a literal would not.
    const raw = JSON.parse(
      '{"__proto__":{"lastGrade":"good"},"constructor":{"repetitions":1,"nextReviewAt":1,"lastGrade":"good"},' +
        '"prototype":{"repetitions":1,"nextReviewAt":1,"lastGrade":"good"},' +
        '"card_ok":{"repetitions":1,"nextReviewAt":1,"lastGrade":"good"}}',
    );
    const progress = normalizeStudyProgress(raw);
    expect(Object.keys(progress)).toEqual(['card_ok']);
    expect(Object.getPrototypeOf(progress)).toBeNull();
  });

  it('caps how many cards are tracked', () => {
    const raw: Record<string, unknown> = {};
    for (let i = 0; i < 2_500; i += 1) {
      raw[`card_${i}`] = { repetitions: 0, nextReviewAt: 0, lastGrade: 'good' };
    }
    expect(Object.keys(normalizeStudyProgress(raw))).toHaveLength(2_000);
  });
});

/**
 * Renders the hook through a tiny host component so the scheduling effect of
 * `grade()` can be observed on the persisted store, not just on the pure helper.
 */
function mountProgress() {
  const storage = createMemoryStorage();
  const result: { grade: ((cardId: string, value: StudyReviewGrade) => void) | null } = {
    grade: null,
  };
  function Probe() {
    const { grade } = useStudyProgress();
    result.grade = grade;
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const probeRoot = createRoot(container);
  const originalStorage = window.localStorage;
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
  act(() => {
    probeRoot.render(<Probe />);
  });
  return {
    storage,
    grade(cardId: string, value: StudyReviewGrade) {
      act(() => {
        result.grade!(cardId, value);
      });
    },
    cleanup() {
      act(() => {
        probeRoot.unmount();
      });
      container.remove();
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        value: originalStorage,
      });
    },
  };
}

describe('useStudyProgress scheduling', () => {
  it('schedules the first "good" two days out, not four', () => {
    const probe = mountProgress();
    try {
      const before = Date.now();
      probe.grade('card_a', 'good');
      const stored = readStudyProgress(probe.storage).card_a!;
      const days = Math.round((stored.nextReviewAt - before) / 86_400_000);
      // previousRepetitions is 0 on the first review: 2 * 2^0 = 2 days.
      expect(days).toBe(2);
      expect(stored.repetitions).toBe(1);

      probe.grade('card_a', 'good');
      const second = readStudyProgress(probe.storage).card_a!;
      const secondDays = Math.round((second.nextReviewAt - before) / 86_400_000);
      // Second review: 2 * 2^1 = 4 days from the second review, not 6.
      expect(secondDays).toBe(4);
      expect(second.repetitions).toBe(2);
    } finally {
      probe.cleanup();
    }
  });
});

describe('progress persistence', () => {
  it('round trips through storage', () => {
    const storage = createMemoryStorage();
    writeStudyProgress(
      { card_a: { repetitions: 1, nextReviewAt: 42, lastGrade: 'hard' } },
      storage,
    );
    expect(storage.getItem(STUDY_PROGRESS_STORAGE_KEY)).toBeTruthy();
    expect(readStudyProgress(storage)).toEqual({
      card_a: { repetitions: 1, nextReviewAt: 42, lastGrade: 'hard' },
    });
  });

  it('returns an empty map when storage holds junk', () => {
    const storage = createMemoryStorage();
    storage.setItem(STUDY_PROGRESS_STORAGE_KEY, '{not json');
    expect(readStudyProgress(storage)).toEqual({});
  });
});
