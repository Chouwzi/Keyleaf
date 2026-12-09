// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRANSCRIPT_LANGUAGE,
  normalizeTranscriptLanguage,
  readStoredTranscriptLanguage,
  TRANSCRIPT_LANGUAGE_STORAGE_KEY,
  writeStoredTranscriptLanguage,
} from './transcriptLanguage';

function makeMemStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe('spoken language storage', () => {
  it('defaults when nothing is saved yet', () => {
    expect(readStoredTranscriptLanguage(makeMemStorage())).toBe(DEFAULT_TRANSCRIPT_LANGUAGE);
  });

  it('round-trips a chosen language', () => {
    const storage = makeMemStorage();
    writeStoredTranscriptLanguage('ja-JP', storage);
    expect(storage.getItem(TRANSCRIPT_LANGUAGE_STORAGE_KEY)).toBe('ja-JP');
    expect(readStoredTranscriptLanguage(storage)).toBe('ja-JP');
  });

  it('stores the default instead of an unusable value', () => {
    const storage = makeMemStorage();
    writeStoredTranscriptLanguage('klingon', storage);
    expect(storage.getItem(TRANSCRIPT_LANGUAGE_STORAGE_KEY)).toBe(DEFAULT_TRANSCRIPT_LANGUAGE);
    expect(normalizeTranscriptLanguage(storage.getItem(TRANSCRIPT_LANGUAGE_STORAGE_KEY))).toBe(
      DEFAULT_TRANSCRIPT_LANGUAGE,
    );
  });

  it('survives storage that cannot be read or written', () => {
    const faulty = {
      get length() {
        return 0;
      },
      clear: () => undefined,
      getItem: () => {
        throw new Error('blocked');
      },
      key: () => null,
      removeItem: () => undefined,
      setItem: () => {
        throw new Error('quota');
      },
    } as unknown as Storage;

    expect(() => writeStoredTranscriptLanguage('en-US', faulty)).not.toThrow();
    expect(readStoredTranscriptLanguage(faulty)).toBe(DEFAULT_TRANSCRIPT_LANGUAGE);
  });

  it('does nothing without any storage available', () => {
    expect(() => writeStoredTranscriptLanguage('en-US', null)).not.toThrow();
    expect(readStoredTranscriptLanguage(null)).toBe(DEFAULT_TRANSCRIPT_LANGUAGE);
  });
});
