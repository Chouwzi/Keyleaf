import type {
  AppSettings,
  Course,
  Lecture,
  NoteBlock,
  SearchHit,
} from '../types';

const STORAGE_KEY = 'voicenote:pc:notebook:v1';
const AUDIO_DB_NAME = 'voicenote_pc_audio';
const AUDIO_STORE_NAME = 'lecture_audio';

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

export async function savePcAudioBlob(lectureId: string, blob: Blob): Promise<void> {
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
  if (!db) return null;
  return new Promise<Blob | null>((resolve) => {
    const tx = db.transaction(AUDIO_STORE_NAME, 'readonly');
    const req = tx.objectStore(AUDIO_STORE_NAME).get(lectureId);
    req.onsuccess = () => {
      db.close();
      resolve(req.result instanceof Blob ? req.result : null);
    };
    req.onerror = () => {
      db.close();
      resolve(null);
    };
  });
}

export async function deletePcAudioBlob(lectureId: string): Promise<void> {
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
