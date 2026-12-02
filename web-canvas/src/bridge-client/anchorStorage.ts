export interface SavedAnchor {
  lectureId: string;
  blockId: string;
}

const ANCHOR_STORAGE_KEY = 'voicenote:saved_anchor';

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) {
      return null;
    }
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function readSavedAnchor(): SavedAnchor | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(ANCHOR_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as SavedAnchor).lectureId === 'string' &&
      (parsed as SavedAnchor).lectureId.length > 0 &&
      typeof (parsed as SavedAnchor).blockId === 'string' &&
      (parsed as SavedAnchor).blockId.length > 0
    ) {
      return {
        lectureId: (parsed as SavedAnchor).lectureId,
        blockId: (parsed as SavedAnchor).blockId,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeSavedAnchor(lectureId: string, blockId: string): void {
  const storage = getStorage();
  if (!storage || !lectureId || !blockId) return;
  try {
    storage.setItem(ANCHOR_STORAGE_KEY, JSON.stringify({ lectureId, blockId }));
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

export function clearSavedAnchor(lectureId?: string): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (lectureId !== undefined) {
      const existing = readSavedAnchor();
      if (!existing || existing.lectureId !== lectureId) {
        return;
      }
    }
    storage.removeItem(ANCHOR_STORAGE_KEY);
  } catch {
    // Ignore storage sandbox restrictions
  }
}
