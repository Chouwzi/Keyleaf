export interface SavedAnchor {
  lectureId: string;
  blockId: string;
}

export const ANCHOR_STORAGE_KEY = 'keyleaf:saved_anchor';
export const LEGACY_ANCHOR_STORAGE_KEY = 'voicenote:saved_anchor';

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
    let raw = storage.getItem(ANCHOR_STORAGE_KEY);
    let fromLegacy = false;
    if (!raw) {
      raw = storage.getItem(LEGACY_ANCHOR_STORAGE_KEY);
      fromLegacy = Boolean(raw);
    }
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
      if (fromLegacy) {
        try {
          storage.setItem(ANCHOR_STORAGE_KEY, raw);
          storage.removeItem(LEGACY_ANCHOR_STORAGE_KEY);
        } catch {
          // Ignore storage quota or sandbox restrictions
        }
      }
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
    storage.removeItem(LEGACY_ANCHOR_STORAGE_KEY);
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
    storage.removeItem(LEGACY_ANCHOR_STORAGE_KEY);
  } catch {
    // Ignore storage sandbox restrictions
  }
}
