import { useCallback, useEffect, useRef, useState } from 'react';
import type { HostRuntime, Lecture, NoteBlock } from '../bridge-client';

export interface SavedAnchor {
  lectureId: string;
  blockId: string;
}

export const ANCHOR_STORAGE_KEY = 'keyleaf:saved_anchor';
export const LEGACY_ANCHOR_STORAGE_KEY = 'voicenote:saved_anchor';

function getSessionStorage(): Storage | null {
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
  const storage = getSessionStorage();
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
  const storage = getSessionStorage();
  if (!storage || !lectureId || !blockId) return;
  try {
    storage.setItem(ANCHOR_STORAGE_KEY, JSON.stringify({ lectureId, blockId }));
    storage.removeItem(LEGACY_ANCHOR_STORAGE_KEY);
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

export function clearSavedAnchor(lectureId?: string): void {
  const storage = getSessionStorage();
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

export interface UseScrollAnchorSessionOptions {
  runtime: HostRuntime;
  hydrated: boolean;
  generation: number;
  activeLectureId: string | null;
  blocks: readonly NoteBlock[];
}

export function useScrollAnchorSession({
  runtime,
  hydrated,
  generation,
  activeLectureId,
  blocks,
}: UseScrollAnchorSessionOptions) {
  const [restoreAnchorBlockId, setRestoreAnchorBlockId] = useState<string | null>(null);
  const anchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingAnchorLectureRef = useRef<string | null>(null);
  const pendingRestoreAnchorRef = useRef<SavedAnchor | null>(null);

  const cancelPendingAnchor = useCallback((lectureId?: string) => {
    if (!anchorTimerRef.current) return;
    if (lectureId !== undefined && pendingAnchorLectureRef.current !== lectureId) return;
    clearTimeout(anchorTimerRef.current);
    anchorTimerRef.current = null;
    pendingAnchorLectureRef.current = null;
  }, []);

  useEffect(() => () => cancelPendingAnchor(), [cancelPendingAnchor]);

  const prepareStartAnchor = useCallback((): string | null => {
    const savedAnchor = readSavedAnchor();
    pendingRestoreAnchorRef.current = savedAnchor;
    return savedAnchor?.blockId ?? null;
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    if (activeLectureId === null) {
      cancelPendingAnchor();
      pendingRestoreAnchorRef.current = null;
      clearSavedAnchor();
      setRestoreAnchorBlockId(null);
      return;
    }
    const pending = pendingRestoreAnchorRef.current;
    if (!pending) return;
    const matchesLecture =
      pending.lectureId.length === 0 || pending.lectureId === activeLectureId;
    if (matchesLecture && blocks.some((b) => b.id === pending.blockId)) {
      setRestoreAnchorBlockId(pending.blockId);
    }
    pendingRestoreAnchorRef.current = null;
  }, [hydrated, generation, activeLectureId, blocks, cancelPendingAnchor]);

  const handleSaveAnchor = useCallback(
    (lectureId: string, blockId: string | null) => {
      cancelPendingAnchor();
      pendingAnchorLectureRef.current = lectureId;
      anchorTimerRef.current = setTimeout(() => {
        anchorTimerRef.current = null;
        pendingAnchorLectureRef.current = null;
        if (blockId) {
          writeSavedAnchor(lectureId, blockId);
        } else {
          clearSavedAnchor(lectureId);
        }
        void runtime.submit('notebook.saveAnchor', { lectureId, blockId });
      }, 300);
    },
    [cancelPendingAnchor, runtime],
  );

  const handleAnchorRestored = useCallback(() => {
    setRestoreAnchorBlockId(null);
  }, []);

  const clearAnchorForLecture = useCallback(
    (lectureId: string) => {
      cancelPendingAnchor(lectureId);
      clearSavedAnchor(lectureId);
      if (pendingRestoreAnchorRef.current?.lectureId === lectureId) {
        pendingRestoreAnchorRef.current = null;
      }
    },
    [cancelPendingAnchor],
  );

  const clearAnchorsForCourse = useCallback(
    (courseId: string, activeCourseId: string | null, lectures: readonly Lecture[]) => {
      for (const lecture of lectures) {
        if (lecture.courseId === courseId) {
          cancelPendingAnchor(lecture.id);
          clearSavedAnchor(lecture.id);
          if (pendingRestoreAnchorRef.current?.lectureId === lecture.id) {
            pendingRestoreAnchorRef.current = null;
          }
        }
      }
      if (activeCourseId === courseId) {
        cancelPendingAnchor();
        clearSavedAnchor();
        pendingRestoreAnchorRef.current = null;
      }
    },
    [cancelPendingAnchor],
  );

  return {
    restoreAnchorBlockId,
    prepareStartAnchor,
    cancelPendingAnchor,
    handleSaveAnchor,
    handleAnchorRestored,
    clearAnchorForLecture,
    clearAnchorsForCourse,
  };
}
