import {
  DEFAULT_NOTE_PREFERENCES,
  normalizeNoteCapturePreferences,
  type NoteCapturePreferences,
} from '../../shared/noteFormatting';
import type { QaTurn } from '../transport';
import type {
  AppSettings,
  BlockDelta,
  BlockType,
  CalloutKind,
  Course,
  Lecture,
  NoteBlock,
  SearchHit,
} from '../types';

const STORAGE_KEY = 'voicenote:pc:notebook:v1';
const STUDIO_PREFS_STORAGE_KEY = 'voicenote_studio_preferences_v1';
const AUDIO_DB_NAME = 'voicenote_pc_audio';
const AUDIO_STORE_NAME = 'lecture_audio';
const DEFAULT_MIC_SENSITIVITY = 75;

export interface StudioCapturePreferences extends NoteCapturePreferences {
  micSensitivity: number;
  noiseSuppression: boolean;
}

function resolveDefaultStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  if (typeof localStorage !== 'undefined') return localStorage;
  return null;
}

export function readStoredNotePreferences(storage?: Storage | null): NoteCapturePreferences {
  const target = resolveDefaultStorage(storage);
  if (!target) return { ...DEFAULT_NOTE_PREFERENCES };
  try {
    const raw = target.getItem(STUDIO_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_NOTE_PREFERENCES };
    return normalizeNoteCapturePreferences(JSON.parse(raw) as Partial<NoteCapturePreferences>);
  } catch {
    return { ...DEFAULT_NOTE_PREFERENCES };
  }
}

export function readStoredStudioCapturePreferences(
  storage?: Storage | null,
): StudioCapturePreferences {
  const target = resolveDefaultStorage(storage);
  const notePrefs = readStoredNotePreferences(target);
  let noiseSuppression = true;
  let micSensitivity = DEFAULT_MIC_SENSITIVITY;
  if (target) {
    try {
      const raw = target.getItem(STUDIO_PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          noiseSuppression?: unknown;
          micSensitivity?: unknown;
        };
        noiseSuppression = parsed.noiseSuppression !== false;
        if (typeof parsed.micSensitivity === 'number' && Number.isFinite(parsed.micSensitivity)) {
          micSensitivity = Math.min(100, Math.max(0, Math.round(parsed.micSensitivity)));
        }
      }
    } catch {
      noiseSuppression = true;
      micSensitivity = DEFAULT_MIC_SENSITIVITY;
    }
  }
  return { ...notePrefs, micSensitivity, noiseSuppression };
}

export const DEFAULT_PC_SETTINGS: AppSettings = {
  baseUrl: 'http://127.0.0.1:8045/v1',
  apiKey: 'sk-test',
  liveModel: 'gemini-4-hydrogen-low',
  consolidatorModel: 'gemini-4-hydrogen-medium',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

interface PersistedNotebookState {
  courses: Course[];
  lectures: Lecture[];
  blocksByLecture: Record<string, NoteBlock[]>;
  qaByLecture: Record<string, QaTurn[]>;
  activeCourseId: string | null;
  activeLectureId: string | null;
  settings: AppSettings;
  revision: number;
}

export function foldVietnameseText(input: string): string {
  return input
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function nextFractionalSortKey(lastKey: string | null): string {
  if (!lastKey) return 'm000001';
  const match = lastKey.match(/^([a-z]+)(\d+)$/);
  if (!match) return `${lastKey}_1`;
  const prefix = match[1]!;
  const num = Number.parseInt(match[2]!, 10) + 1;
  return `${prefix}${String(num).padStart(6, '0')}`;
}

export function betweenSortKey(afterKey: string, beforeKey: string | null): string {
  if (!beforeKey) return nextFractionalSortKey(afterKey);
  return `${afterKey}m`;
}

export interface PcNotebookStoreOptions {
  storage?: Storage | null;
}

export class PcNotebookStore {
  private readonly storage: Storage | null;
  private state: PersistedNotebookState;

  constructor(options: PcNotebookStoreOptions = {}) {
    this.storage =
      options.storage !== undefined
        ? options.storage
        : typeof window !== 'undefined' && window.localStorage
          ? window.localStorage
          : null;
    this.state = this.loadInitialState();
  }

  private loadInitialState(): PersistedNotebookState {
    if (this.storage) {
      try {
        const raw = this.storage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<PersistedNotebookState>;
          if (parsed && Array.isArray(parsed.courses) && Array.isArray(parsed.lectures)) {
            return {
              courses: parsed.courses,
              lectures: parsed.lectures.map((lec) =>
                lec.status === 'RECORDING' ? { ...lec, status: 'PAUSED' } : lec,
              ),
              blocksByLecture: parsed.blocksByLecture ?? {},
              qaByLecture: parsed.qaByLecture ?? {},
              activeCourseId: parsed.activeCourseId ?? parsed.courses[0]?.id ?? null,
              activeLectureId: parsed.activeLectureId ?? null,
              settings: { ...DEFAULT_PC_SETTINGS, ...(parsed.settings ?? {}) },
              revision: typeof parsed.revision === 'number' ? parsed.revision : 1,
            };
          }
        }
      } catch {
        // Ignore corrupted storage and start fresh
      }
    }

    return {
      courses: [],
      lectures: [],
      blocksByLecture: {},
      qaByLecture: {},
      activeCourseId: null,
      activeLectureId: null,
      settings: { ...DEFAULT_PC_SETTINGS },
      revision: 1,
    };
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // Ignore quota errors
    }
  }

  getCourses(): Course[] {
    return this.state.courses;
  }

  getLectures(): Lecture[] {
    return this.state.lectures;
  }

  getActiveCourseId(): string | null {
    return this.state.activeCourseId;
  }

  getActiveLectureId(): string | null {
    return this.state.activeLectureId;
  }

  getSettings(): AppSettings {
    return this.state.settings;
  }

  getRevision(): number {
    return this.state.revision;
  }

  bumpRevision(): number {
    this.state.revision += 1;
    this.persist();
    return this.state.revision;
  }

  getBlocks(lectureId: string | null): NoteBlock[] {
    if (!lectureId) return [];
    return this.state.blocksByLecture[lectureId] ?? [];
  }

  setBlocks(lectureId: string, blocks: NoteBlock[]): void {
    this.state.blocksByLecture[lectureId] = blocks;
    this.state.revision += 1;
    this.persist();
  }

  insertAudioBookmark(lectureId: string, startMs: number, endMs: number): BlockDelta[] {
    const blocks = [...this.getBlocks(lectureId)];
    const now = Date.now();
    const bookmark: NoteBlock = {
      id: `bm_${now}_${Math.random().toString(36).slice(2, 6)}`,
      lectureId,
      sortKey: nextFractionalSortKey(blocks[blocks.length - 1]?.sortKey ?? null),
      type: 'audio_bookmark',
      contentMd: 'Saved audio clip (tap timestamp to listen)',
      codeLang: null,
      calloutKind: null,
      audioStartMs: startMs,
      audioEndMs: endMs,
      status: 'stable',
      supersededBy: null,
      revision: this.state.revision + 1,
      updatedAt: now,
    };
    const prevActive = [...blocks].reverse().find((b) => b.status !== 'retracted');
    blocks.push(bookmark);
    this.setBlocks(lectureId, blocks);
    return [{ type: 'insert', block: bookmark, afterBlockId: prevActive?.id ?? null }];
  }

  applyUserEditBlock(input: {
    lectureId: string;
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }): BlockDelta[] {
    const blocks = [...this.getBlocks(input.lectureId)];
    const idx = blocks.findIndex((b) => b.id === input.blockId);
    if (idx < 0) return [];
    const prev = blocks[idx]!;
    const updated: NoteBlock = {
      ...prev,
      type: input.type ?? prev.type,
      contentMd: input.contentMd,
      codeLang: input.codeLang !== undefined ? input.codeLang : prev.codeLang,
      status: 'user_locked',
      revision: this.state.revision + 1,
      updatedAt: Date.now(),
    };
    blocks[idx] = updated;
    this.setBlocks(input.lectureId, blocks);
    return [{ type: 'update', block: updated }];
  }

  applyUserCreateBlock(input: {
    lectureId: string;
    afterBlockId?: string | null;
    type: BlockType;
    contentMd: string;
    codeLang?: string | null;
    calloutKind?: CalloutKind | null;
  }): BlockDelta[] {
    const blocks = [...this.getBlocks(input.lectureId)];
    const now = Date.now();
    const afterIdx = input.afterBlockId ? blocks.findIndex((b) => b.id === input.afterBlockId) : -1;
    const sortKey =
      afterIdx >= 0
        ? betweenSortKey(blocks[afterIdx]!.sortKey, blocks[afterIdx + 1]?.sortKey ?? null)
        : nextFractionalSortKey(blocks[blocks.length - 1]?.sortKey ?? null);
    const created: NoteBlock = {
      id: `user_${now}_${Math.random().toString(36).slice(2, 6)}`,
      lectureId: input.lectureId,
      sortKey,
      type: input.type,
      contentMd: input.contentMd,
      codeLang: input.codeLang ?? null,
      calloutKind: input.calloutKind ?? null,
      audioStartMs: 0,
      audioEndMs: 0,
      status: 'user_locked',
      supersededBy: null,
      revision: this.state.revision + 1,
      updatedAt: now,
    };
    if (afterIdx >= 0) blocks.splice(afterIdx + 1, 0, created);
    else blocks.push(created);
    this.setBlocks(input.lectureId, blocks);
    return [{ type: 'insert', block: created, afterBlockId: afterIdx >= 0 ? blocks[afterIdx]!.id : null }];
  }

  getQaTurns(lectureId: string | null): QaTurn[] {
    if (!lectureId) return [];
    return this.state.qaByLecture[lectureId] ?? [];
  }

  setQaTurns(lectureId: string, turns: QaTurn[]): void {
    this.state.qaByLecture[lectureId] = turns;
    this.persist();
  }

  clearQaTurns(lectureId: string): void {
    delete this.state.qaByLecture[lectureId];
    this.persist();
  }

  selectCourse(courseId: string): void {
    this.state.activeCourseId = courseId;
    const courseLectures = this.state.lectures.filter((l) => l.courseId === courseId);
    this.state.activeLectureId = courseLectures[0]?.id ?? null;
    this.persist();
  }

  selectLecture(lectureId: string): boolean {
    const target = this.state.lectures.find((l) => l.id === lectureId);
    if (!target) return false;
    this.state.activeCourseId = target.courseId;
    this.state.activeLectureId = target.id;
    this.persist();
    return true;
  }

  saveCourse(input: {
    id?: string | null;
    title: string;
    colorHex: string;
    glossaryHint?: string;
  }): Course {
    const now = Date.now();
    const existingIdx = input.id
      ? this.state.courses.findIndex((c) => c.id === input.id)
      : -1;
    let saved: Course;
    if (existingIdx >= 0) {
      const prev = this.state.courses[existingIdx]!;
      saved = {
        ...prev,
        title: input.title.trim(),
        colorHex: input.colorHex,
        glossaryHint: input.glossaryHint ?? prev.glossaryHint,
        updatedAt: now,
      };
      this.state.courses[existingIdx] = saved;
    } else {
      saved = {
        id: `course_${now}_${Math.floor(Math.random() * 1000)}`,
        title: input.title.trim(),
        colorHex: input.colorHex,
        glossaryHint: input.glossaryHint ?? '',
        createdAt: now,
        updatedAt: now,
      };
      this.state.courses = [saved, ...this.state.courses];
      this.state.activeCourseId = saved.id;
      this.state.activeLectureId = null;
    }
    this.state.revision += 1;
    this.persist();
    return saved;
  }

  deleteCourse(courseId: string): string[] {
    const removedLectureIds = this.state.lectures
      .filter((l) => l.courseId === courseId)
      .map((l) => l.id);
    for (const id of removedLectureIds) {
      delete this.state.blocksByLecture[id];
      delete this.state.qaByLecture[id];
    }
    this.state.lectures = this.state.lectures.filter((l) => l.courseId !== courseId);
    this.state.courses = this.state.courses.filter((c) => c.id !== courseId);
    if (this.state.activeCourseId === courseId) {
      this.state.activeCourseId = this.state.courses[0]?.id ?? null;
      const nextLec = this.state.lectures.find((l) => l.courseId === this.state.activeCourseId);
      this.state.activeLectureId = nextLec?.id ?? null;
    }
    this.state.revision += 1;
    this.persist();
    return removedLectureIds;
  }

  createLecture(courseId: string, title?: string | null): Lecture {
    const now = Date.now();
    const count = this.state.lectures.filter((l) => l.courseId === courseId).length;
    const lecture: Lecture = {
      id: `lec_${now}_${Math.floor(Math.random() * 1000)}`,
      courseId,
      title: title?.trim() || `Session ${count + 1}`,
      startedAt: now,
      endedAt: null,
      durationMs: 0,
      audioPath: `pc_audio_${now}`,
      status: 'RECORDING',
    };
    this.state.lectures = [lecture, ...this.state.lectures];
    this.state.activeCourseId = courseId;
    this.state.activeLectureId = lecture.id;
    this.state.blocksByLecture[lecture.id] = [];
    this.state.revision += 1;
    this.persist();
    return lecture;
  }

  updateLecture(lectureId: string, patch: Partial<Lecture>): Lecture | null {
    let updated: Lecture | null = null;
    this.state.lectures = this.state.lectures.map((lec) => {
      if (lec.id !== lectureId) return lec;
      updated = { ...lec, ...patch };
      return updated;
    });
    if (updated) {
      this.state.revision += 1;
      this.persist();
    }
    return updated;
  }

  deleteLecture(lectureId: string): void {
    this.state.lectures = this.state.lectures.filter((l) => l.id !== lectureId);
    delete this.state.blocksByLecture[lectureId];
    delete this.state.qaByLecture[lectureId];
    if (this.state.activeLectureId === lectureId) {
      const fallback = this.state.lectures.find((l) => l.courseId === this.state.activeCourseId);
      this.state.activeLectureId = fallback?.id ?? null;
    }
    this.state.revision += 1;
    this.persist();
  }

  saveSettings(settings: AppSettings): void {
    this.state.settings = { ...settings };
    this.state.revision += 1;
    this.persist();
  }

  search(query: string): SearchHit[] {
    const q = foldVietnameseText(query.trim());
    if (!q) return [];
    const hits: SearchHit[] = [];

    for (const lec of this.state.lectures) {
      const course = this.state.courses.find((c) => c.id === lec.courseId);
      const blocks = (this.state.blocksByLecture[lec.id] ?? []).filter(
        (b) => b.status !== 'retracted',
      );
      const titleMatched =
        foldVietnameseText(lec.title).includes(q) ||
        (course ? foldVietnameseText(course.title).includes(q) : false);

      let matchedBlockInLecture = false;
      for (const block of blocks) {
        if (foldVietnameseText(block.contentMd).includes(q)) {
          matchedBlockInLecture = true;
          hits.push({
            blockId: block.id,
            lectureId: lec.id,
            lectureTitle: lec.title,
            courseId: lec.courseId,
            courseTitle: course?.title ?? 'Course',
            blockType: block.type,
            snippet: block.contentMd.slice(0, 140),
            audioStartMs: block.audioStartMs,
            rank: hits.length + 1,
          });
        }
      }

      if (titleMatched && !matchedBlockInLecture) {
        hits.push({
          blockId: blocks[0]?.id ?? lec.id,
          lectureId: lec.id,
          lectureTitle: lec.title,
          courseId: lec.courseId,
          courseTitle: course?.title ?? 'Course',
          blockType: blocks[0]?.type ?? 'h1',
          snippet: blocks[0]?.contentMd.slice(0, 140) ?? lec.title,
          audioStartMs: blocks[0]?.audioStartMs ?? 0,
          rank: hits.length + 1,
        });
      }
    }

    return hits.slice(0, 40);
  }
}

function openAudioDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(AUDIO_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(AUDIO_STORE_NAME)) {
          db.createObjectStore(AUDIO_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

const memoryAudioBlobs = new Map<string, Blob>();

export async function savePcAudioBlob(lectureId: string, blob: Blob): Promise<void> {
  memoryAudioBlobs.set(lectureId, blob);
  const db = await openAudioDatabase();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(AUDIO_STORE_NAME, 'readwrite');
    tx.objectStore(AUDIO_STORE_NAME).put(blob, lectureId);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      resolve();
    };
  });
}

export async function loadPcAudioBlob(lectureId: string): Promise<Blob | null> {
  const db = await openAudioDatabase();
  if (!db) return memoryAudioBlobs.get(lectureId) ?? null;
  return new Promise<Blob | null>((resolve) => {
    const tx = db.transaction(AUDIO_STORE_NAME, 'readonly');
    const req = tx.objectStore(AUDIO_STORE_NAME).get(lectureId);
    req.onsuccess = () => {
      db.close();
      resolve(req.result instanceof Blob ? req.result : (memoryAudioBlobs.get(lectureId) ?? null));
    };
    req.onerror = () => {
      db.close();
      resolve(memoryAudioBlobs.get(lectureId) ?? null);
    };
  });
}

export async function deletePcAudioBlob(lectureId: string): Promise<void> {
  memoryAudioBlobs.delete(lectureId);
  const db = await openAudioDatabase();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(AUDIO_STORE_NAME, 'readwrite');
    tx.objectStore(AUDIO_STORE_NAME).delete(lectureId);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      resolve();
    };
  });
}
