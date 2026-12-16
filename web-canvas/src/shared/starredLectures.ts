export const STARRED_LECTURES_STORAGE_KEY = 'keyleaf_starred_lectures_v1';
export const STARRED_LECTURES_CHANGED = 'keyleaf-starred-lectures-changed';

const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const MAX_STARRED_LECTURE_IDS = 500;
const MAX_STARRED_ID_LENGTH = 128;

export interface StarredLecturesChangeDetail {
  source: 'local' | 'remote' | 'scope';
  lectureId?: string;
  starred?: boolean;
}

let activeStarredUserScope: string | null = null;

function sanitizeStoredText(value: string): string {
  return value.replace(CONTROL_AND_BIDI_RE, '').trim();
}

function sanitizeScopeId(raw: string | null): string | null {
  if (!raw || raw.trim().length === 0) return null;
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96) || null;
}

function resolveStorage(explicit?: Storage | null): Storage | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function activeStarredStorageKey(): string {
  return activeStarredUserScope
    ? `${STARRED_LECTURES_STORAGE_KEY}:user:${activeStarredUserScope}`
    : STARRED_LECTURES_STORAGE_KEY;
}

function dispatchStarredChanged(detail: StarredLecturesChangeDetail): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent<StarredLecturesChangeDetail>(STARRED_LECTURES_CHANGED, { detail }));
  } catch {
    window.dispatchEvent(new Event(STARRED_LECTURES_CHANGED));
  }
}

export function setStarredLecturesUserScope(userId: string | null): void {
  const nextScope = sanitizeScopeId(userId);
  if (nextScope === activeStarredUserScope) return;
  activeStarredUserScope = nextScope;
  dispatchStarredChanged({ source: 'scope' });
}

export function getStarredLecturesUserScope(): string | null {
  return activeStarredUserScope;
}

export function readStarredLectureIds(storage?: Storage | null): string[] {
  const target = resolveStorage(storage);
  if (!target) return [];
  try {
    const raw = target.getItem(activeStarredStorageKey());
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const unique = new Set<string>();
    for (const item of parsed) {
      if (typeof item === 'string') {
        const clean = sanitizeStoredText(item);
        if (clean.length > 0 && clean.length <= MAX_STARRED_ID_LENGTH) {
          unique.add(clean);
          if (unique.size >= MAX_STARRED_LECTURE_IDS) break;
        }
      }
    }
    return Array.from(unique);
  } catch {
    return [];
  }
}

export function writeStarredLectureIds(
  ids: readonly string[],
  storage?: Storage | null,
  notifyDetail?: StarredLecturesChangeDetail,
): void {
  const target = resolveStorage(storage);
  if (target) {
    try {
      const unique: string[] = [];
      const seen = new Set<string>();
      for (const id of ids) {
        if (typeof id !== 'string') continue;
        const clean = sanitizeStoredText(id);
        if (clean.length > 0 && clean.length <= MAX_STARRED_ID_LENGTH && !seen.has(clean)) {
          seen.add(clean);
          unique.push(clean);
          if (unique.length >= MAX_STARRED_LECTURE_IDS) break;
        }
      }
      target.setItem(activeStarredStorageKey(), JSON.stringify(unique));
    } catch {
      // Ignore restricted storage environments
    }
  }
  if (notifyDetail) {
    dispatchStarredChanged(notifyDetail);
  }
}

export function applyRemoteStarredLecture(
  lectureId: string,
  starred: boolean,
  storage?: Storage | null,
): void {
  const clean = sanitizeStoredText(lectureId);
  if (!clean || clean.length > MAX_STARRED_ID_LENGTH) return;
  const current = new Set(readStarredLectureIds(storage));
  const existed = current.has(clean);
  if (starred && !existed) {
    current.add(clean);
    writeStarredLectureIds(Array.from(current), storage, {
      source: 'remote',
      lectureId: clean,
      starred: true,
    });
  } else if (!starred && existed) {
    current.delete(clean);
    writeStarredLectureIds(Array.from(current), storage, {
      source: 'remote',
      lectureId: clean,
      starred: false,
    });
  }
}
