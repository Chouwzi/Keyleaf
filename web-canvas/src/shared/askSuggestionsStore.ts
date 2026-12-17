import { useSyncExternalStore } from 'react';

export const MAX_ASK_SUGGESTIONS = 2;
export const EMPTY_ASK_SUGGESTIONS: readonly string[] = Object.freeze([]);

const STORAGE_PREFIX = 'keyleaf:ask-suggestions:v1:';
const CHANGE_EVENT = 'keyleaf:ask-suggestions-changed';

const EMOJI_AND_ZWJ_RE = /(?:\p{Extended_Pictographic}|\u200d|\ufe0f)/gu;
const LEADING_LIST_MARKER_RE = /^(?:[-*•–—]|\d+[.)])\s+/;
const MARKDOWN_NOISE_RE = /[*_`~#]+/g;
const QUOTE_CHARS = new Set(['"', "'", '“', '”', '‘', '’']);

function stripSurroundingQuotes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && QUOTE_CHARS.has(value[start]!)) start += 1;
  while (end > start && QUOTE_CHARS.has(value[end - 1]!)) end -= 1;
  return value.slice(start, end);
}

const memoryCache = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();

function storageKey(lectureId: string): string {
  return `${STORAGE_PREFIX}${lectureId}`;
}

function readLocalStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function emitSuggestionsChanged(lectureId: string): void {
  for (const listener of listeners) {
    listener();
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { lectureId } }));
    } catch {
      // Ignore event dispatch failures in restricted environments
    }
  }
}

export function sanitizeSuggestedQuestions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];

  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const base = item
      .replace(EMOJI_AND_ZWJ_RE, '')
      .replace(MARKDOWN_NOISE_RE, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(LEADING_LIST_MARKER_RE, '')
      .trim();
    const cleaned = stripSurroundingQuotes(base).trim();

    if (cleaned.length < 6 || cleaned.length > 120) continue;
    const dedupeKey = cleaned.normalize('NFC').toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(cleaned);
    if (out.length >= MAX_ASK_SUGGESTIONS) break;
  }

  return out;
}

export function getAskSuggestions(lectureId: string | null): readonly string[] {
  if (!lectureId) return EMPTY_ASK_SUGGESTIONS;
  const cached = memoryCache.get(lectureId);
  if (cached !== undefined) return cached;

  const storage = readLocalStorage();
  if (!storage) {
    memoryCache.set(lectureId, EMPTY_ASK_SUGGESTIONS);
    return EMPTY_ASK_SUGGESTIONS;
  }

  try {
    const raw = storage.getItem(storageKey(lectureId));
    if (!raw) {
      memoryCache.set(lectureId, EMPTY_ASK_SUGGESTIONS);
      return EMPTY_ASK_SUGGESTIONS;
    }
    const parsed: unknown = JSON.parse(raw);
    const sanitized = sanitizeSuggestedQuestions(parsed);
    const frozen: readonly string[] =
      sanitized.length > 0 ? Object.freeze(sanitized) : EMPTY_ASK_SUGGESTIONS;
    memoryCache.set(lectureId, frozen);
    return frozen;
  } catch {
    memoryCache.set(lectureId, EMPTY_ASK_SUGGESTIONS);
    return EMPTY_ASK_SUGGESTIONS;
  }
}

export function setAskSuggestions(lectureId: string, rawQuestions: unknown): readonly string[] {
  if (!lectureId) return EMPTY_ASK_SUGGESTIONS;
  const sanitized = sanitizeSuggestedQuestions(rawQuestions);
  if (sanitized.length === 0) {
    return getAskSuggestions(lectureId);
  }

  const current = getAskSuggestions(lectureId);
  if (areStringArraysEqual(current, sanitized)) {
    return current;
  }

  const frozen: readonly string[] = Object.freeze(sanitized);
  memoryCache.set(lectureId, frozen);
  const storage = readLocalStorage();
  if (storage) {
    try {
      storage.setItem(storageKey(lectureId), JSON.stringify(sanitized));
    } catch {
      // Fall back to in-memory cache when storage is unavailable or full
    }
  }
  emitSuggestionsChanged(lectureId);
  return frozen;
}

export function clearAskSuggestions(lectureId: string): void {
  if (!lectureId) return;
  const hadCached = memoryCache.has(lectureId) && memoryCache.get(lectureId) !== EMPTY_ASK_SUGGESTIONS;
  memoryCache.delete(lectureId);
  const storage = readLocalStorage();
  let hadStored = false;
  if (storage) {
    try {
      hadStored = storage.getItem(storageKey(lectureId)) !== null;
      storage.removeItem(storageKey(lectureId));
    } catch {
      // Ignore storage failures
    }
  }
  if (hadCached || hadStored) {
    emitSuggestionsChanged(lectureId);
  }
}

function subscribeAskSuggestions(callback: () => void): () => void {
  listeners.add(callback);
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {
      listeners.delete(callback);
    };
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key === null) {
      memoryCache.clear();
      callback();
      return;
    }
    if (event.key.startsWith(STORAGE_PREFIX)) {
      const id = event.key.slice(STORAGE_PREFIX.length);
      memoryCache.delete(id);
      callback();
    }
  };

  window.addEventListener('storage', handleStorage);
  return () => {
    listeners.delete(callback);
    window.removeEventListener('storage', handleStorage);
  };
}

export function useAskSuggestions(lectureId: string | null): readonly string[] {
  return useSyncExternalStore(
    subscribeAskSuggestions,
    () => getAskSuggestions(lectureId),
    () => EMPTY_ASK_SUGGESTIONS,
  );
}
