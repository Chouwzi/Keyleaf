import { validateImportedAudioFile } from './audioImportValidation';
import { appendMockLectureQaTurn } from './live-browser/pcTutorChat';
import type { AudioCaptureMode, QaTurn, TransportPort } from './transport';
import {
  parseKotlinMessage,
  type AppSettings,
  type AppTheme,
  type AudioStatusPayload,
  type BlockDelta,
  type Course,
  type HydrateStatePayload,
  type KotlinToWebMessage,
  type Lecture,
  type NoteBlock,
  type PermissionStatus,
  type PlaybackProgress,
  type SearchHit,
  type WebToKotlinMessage,
} from './types';

export interface BrowserMockHook {
  pushKotlinMessage: (message: unknown) => boolean;
  resetEmptyState: () => void;
  seedDemoWorkspace: () => void;
  setOfflineQueue: (pendingChunks: number, online?: boolean) => void;
  setMicSilenced: (silenced: boolean) => void;
  setPermissions: (partial: Partial<PermissionStatus>) => void;
}

export interface BrowserMockAdapterOptions {
  targetWindow?: Window;
  autoInstallHook?: boolean;
  seedDemo?: boolean;
}

const DEFAULT_SETTINGS: AppSettings = {
  baseUrl: 'http://127.0.0.1:8045/v1',
  apiKey: 'sk-test',
  liveModel: 'gemini-4-hydrogen-low',
  consolidatorModel: 'gemini-4-hydrogen-medium',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

function foldVietnamese(input: string): string {
  return input.toLowerCase().replace(/đ/g, 'd').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function createIdleAudioStatus(rmsDb = -60): AudioStatusPayload {
  return { lectureId: null, captureState: 'IDLE', elapsedMs: 0, rmsDb, pendingChunks: 0, isSilenced: false };
}

function makeMockBlock(id: string, lectureId: string, sortKey: string, type: NoteBlock['type'], contentMd: string, audioStartMs: number, audioEndMs: number, updatedAt: number, extra: Partial<NoteBlock> = {}): NoteBlock {
  return { id, lectureId, sortKey, type, contentMd, codeLang: null, calloutKind: null, audioStartMs, audioEndMs, status: 'stable', supersededBy: null, revision: 1, updatedAt, ...extra };
}

function createDemoDataset(): { courses: Course[]; lectures: Lecture[]; blocksByLecture: Map<string, NoteBlock[]> } {
  const now = Date.now();
  const mkCourse = (id: string, title: string, colorHex: string, glossaryHint: string, daysAgo: number, hrsAgo: number): Course => ({
    id, title, colorHex, glossaryHint, createdAt: now - 86_400_000 * daysAgo, updatedAt: now - 3_600_000 * hrsAgo,
  });
  const mkLec = (id: string, courseId: string, title: string, startedAgoMs: number, endedAgoMs: number, durationMs: number, audioPath: string): Lecture => ({
    id, courseId, title, startedAt: now - startedAgoMs, endedAt: now - endedAgoMs, durationMs, audioPath, status: 'COMPLETED',
  });
  const c1 = mkCourse('course_dsa', 'Data Structures & Algorithms', '#2563EB', 'AVL tree, Red-Black Tree, Big-O, std::vector, đường đi', 7, 1);
  const c2 = mkCourse('course_os', 'Operating Systems', '#0F766E', 'scheduler, mutex, virtual memory, page fault', 5, 2);
  const c3 = mkCourse('course_eng', 'Academic English', '#B45309', 'thesis statement, synthesis, cohesion', 3, 3);
  const l1 = mkLec('lec_avl', c1.id, 'Balanced Search Trees & Graph Paths', 3_600_000, 480_000, 3_120_000, 'lecture_avl.ogg');
  const l2 = mkLec('lec_sched', c2.id, 'Process Scheduling & Locks', 7_200_000, 4_200_000, 2_700_000, 'lecture_sched.ogg');

  const b = (id: string, lecId: string, key: string, type: NoteBlock['type'], md: string, start: number, end: number, extra: Partial<NoteBlock> = {}) =>
    makeMockBlock(id, lecId, key, type, md, start, end, now, extra);

  const avlBlocks: NoteBlock[] = [
    b('blk_1', l1.id, 'a0', 'h1', 'Balanced Search Trees & Shortest Paths', 0, 14_000),
    b('blk_2', l1.id, 'a1', 'paragraph', 'Trong bài giảng hôm nay, chúng ta phân tích **AVL Tree** và thuật toán tìm **đường đi ngắn nhất** với `std::vector`. Xem thêm tài liệu [CLRS Reference](https://example.edu/clrs) với độ phức tạp $O(\\log n)$.', 14_000, 42_000),
    b('blk_3', l1.id, 'a2', 'h2', 'Rotation & Height Balance', 42_000, 68_000),
    b('blk_4', l1.id, 'a3', 'callout', 'An AVL node keeps balance factor $\\in \\{-1, 0, 1\\}$ after every insertion.', 68_000, 95_000, { calloutKind: 'definition' }),
    b('blk_5', l1.id, 'a4', 'bullet', 'Single right rotation fixes LL imbalance\nDouble left-right rotation fixes LR imbalance', 95_000, 125_000),
    b('blk_6', l1.id, 'a5', 'numbered', 'Compute node height difference\nApply single or double rotation\nUpdate parent height', 125_000, 155_000),
    b('blk_7', l1.id, 'a6', 'math', 'T(n) = O(\\log n) \\quad \\text{for search, insert, delete}', 155_000, 190_000),
    b('blk_8', l1.id, 'a7', 'code', 'int height(Node* n) {\n  return n ? n->height : 0;\n}', 190_000, 235_000, { codeLang: 'cpp' }),
    b('blk_9', l1.id, 'a8', 'callout', 'Expect one tracing question comparing AVL rotations and Red-Black recoloring.', 235_000, 270_000, { calloutKind: 'exam_tip' }),
    b('blk_10', l1.id, 'a9', 'divider', '', 270_000, 275_000),
    b('blk_11', l1.id, 'b0', 'audio_bookmark', 'Lecturer sketched board example for LR rotation.', 275_000, 305_000),
  ];

  const schedBlocks: NoteBlock[] = [
    b('blk_os_1', l2.id, 'a0', 'h1', 'CPU Scheduling Fundamentals', 0, 15_000),
    b('blk_os_2', l2.id, 'a1', 'code', 'def round_robin(queue, quantum=4):\n    return [task for task in queue]', 15_000, 45_000, { codeLang: 'python' }),
  ];

  return { courses: [c1, c2, c3], lectures: [l1, l2], blocksByLecture: new Map([[l1.id, avlBlocks], [l2.id, schedBlocks]]) };
}

export class BrowserMockAdapter implements TransportPort {
  private readonly win: Window | undefined;
  private readonly listeners = new Set<(message: KotlinToWebMessage) => void>();
  private courses: Course[] = [];
  private activeCourseId: string | null = null;
  private lectures: Lecture[] = [];
  private activeLectureId: string | null = null;
  private blocksByLecture = new Map<string, NoteBlock[]>();
  private qaByLecture = new Map<string, QaTurn[]>();
  private qaUndoSnapshots = new Map<string, NoteBlock[]>();
  private importedAudioBlobs = new Map<string, Blob>();
  private captureMode: AudioCaptureMode = 'mic';
  private revision = 1;
  private settings: AppSettings = { ...DEFAULT_SETTINGS };
  private permissions: PermissionStatus = {
    microphoneGranted: true,
    notificationsGranted: true,
    batteryUnrestricted: true,
  };
  private audioStatus: AudioStatusPayload = createIdleAudioStatus(-54);
  private playback: PlaybackProgress = { lectureId: null, positionMs: 0, durationMs: 0, isPlaying: false, speed: 1.0 };
  private liveTimer: ReturnType<typeof setInterval> | null = null;
  private playbackTimer: ReturnType<typeof setInterval> | null = null;
  private liveStep = 0;
  private disposed = false;
  private readonly autoInstallHook: boolean;

  constructor(options: BrowserMockAdapterOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.autoInstallHook = options.autoInstallHook !== false;
    this.captureMode = this.win?.location?.search?.includes('meet=1') ? 'meeting' : 'mic';
    const shouldSeed =
      options.seedDemo ?? Boolean(this.win?.location?.search && this.win.location.search.includes('demo=1'));
    if (shouldSeed) this.applyDemoDataset();
    if (this.autoInstallHook && this.win) this.installWindowHook(this.win);
  }

  supportsMeetingAudio(): boolean {
    return true;
  }
  getCaptureMode(): AudioCaptureMode {
    return this.captureMode;
  }
  setCaptureMode(mode: AudioCaptureMode): void {
    this.captureMode = mode;
  }
  supportsLectureQa(): boolean {
    return true;
  }
  getLectureQaTurns(lectureId: string): QaTurn[] {
    return [...(this.qaByLecture.get(lectureId) ?? [])];
  }
  clearLectureQa(lectureId: string): void {
    this.qaByLecture.delete(lectureId);
  }

  createBlankLecture(courseId: string, title?: string): string | null {
    if (this.disposed || !courseId.trim()) return null;
    const now = Date.now();
    const lecture: Lecture = {
      id: `lec_${now}_${Math.floor(Math.random() * 1000)}`,
      courseId,
      title: title?.trim() || 'Untitled Note',
      startedAt: now,
      endedAt: now,
      durationMs: 0,
      audioPath: '',
      status: 'COMPLETED',
    };
    const starterBlock = makeMockBlock(
      `blk_${now}_0`,
      lecture.id,
      'a0',
      'paragraph',
      '',
      0,
      0,
      now,
      { status: 'user_locked', revision: this.revision + 1 },
    );
    this.lectures = [lecture, ...this.lectures];
    this.activeCourseId = courseId;
    this.activeLectureId = lecture.id;
    this.blocksByLecture.set(lecture.id, [starterBlock]);
    this.revision += 1;
    this.emitHydrate(null);
    return lecture.id;
  }

  async importAudioFile(courseId: string, file: File): Promise<string | null> {
    if (this.disposed || !courseId.trim()) return null;
    if (!this.courses.some((c) => c.id === courseId)) return null;

    const validated = validateImportedAudioFile(file);
    if (!validated.ok) return null;

    const now = Date.now();
    const lecture: Lecture = {
      id: `lec_${now}_${Math.floor(Math.random() * 1000)}`,
      courseId,
      title: validated.title,
      startedAt: now,
      endedAt: now,
      durationMs: 60_000,
      audioPath: validated.filename,
      status: 'COMPLETED',
    };
    const starterBlock = makeMockBlock(
      `bm_${now}_0`,
      lecture.id,
      'a0',
      'audio_bookmark',
      'Audio saved — tap to listen',
      0,
      60_000,
      now,
      { status: 'stable', revision: this.revision + 1 },
    );
    this.importedAudioBlobs.set(lecture.id, file);
    this.lectures = [lecture, ...this.lectures];
    this.activeCourseId = courseId;
    this.activeLectureId = lecture.id;
    this.blocksByLecture.set(lecture.id, [starterBlock]);
    this.revision += 1;
    this.emitHydrate(null);
    return lecture.id;
  }

  async getAudioBlob(lectureId: string): Promise<Blob | null> {
    return this.importedAudioBlobs.get(lectureId) ?? null;
  }

  async askLectureQuestion(lectureId: string, question: string): Promise<QaTurn[]> {
    const existing = this.qaByLecture.get(lectureId) ?? [];
    const lecture = this.lectures.find((l) => l.id === lectureId);
    let blocksMutated = false;
    const nextTurns = appendMockLectureQaTurn(
      existing,
      lectureId,
      lecture?.title ?? 'Current Session',
      this.blocksByLecture.get(lectureId) ?? [],
      question,
      {
        undoSnapshots: this.qaUndoSnapshots,
        onApplyBlocks: (nextBlocks) => {
          this.blocksByLecture.set(lectureId, nextBlocks);
          this.revision += 1;
          blocksMutated = true;
        },
      },
    );
    this.qaByLecture.set(lectureId, nextTurns);
    if (blocksMutated) this.emitHydrate(null);
    return [...nextTurns];
  }

  undoLectureQaEdit(lectureId: string, actionId: string): boolean {
    const key = `${lectureId}:${actionId}`;
    const snapshot = this.qaUndoSnapshots.get(key);
    if (!snapshot) return false;
    this.qaUndoSnapshots.delete(key);
    this.revision += 1;
    this.blocksByLecture.set(
      lectureId,
      snapshot.map((b) => ({ ...b, revision: this.revision })),
    );
    const updatedTurns = (this.qaByLecture.get(lectureId) ?? []).map((t) =>
      t.appliedEdit?.actionId === actionId
        ? { ...t, appliedEdit: { ...t.appliedEdit, undone: true } }
        : t,
    );
    this.qaByLecture.set(lectureId, updatedTurns);
    this.emitHydrate(null);
    return true;
  }

  send(message: WebToKotlinMessage): void {
    if (this.disposed) return;
    const reqId = message.requestId ?? null;

    switch (message.type) {
      case 'Ready':
        this.emitHydrate(reqId);
        break;
      case 'SelectCourse':
        this.activeCourseId = message.payload.courseId;
        this.activeLectureId = this.lectures.find((l) => l.courseId === this.activeCourseId)?.id ?? null;
        this.emitHydrate(reqId);
        break;
      case 'SaveCourse': {
        const now = Date.now();
        const idx = message.payload.id ? this.courses.findIndex((c) => c.id === message.payload.id) : -1;
        if (idx >= 0) {
          const prev = this.courses[idx]!;
          this.courses[idx] = {
            ...prev,
            title: message.payload.title.trim(),
            colorHex: message.payload.colorHex,
            glossaryHint: message.payload.glossaryHint ?? prev.glossaryHint,
            updatedAt: now,
          };
        } else {
          const created: Course = {
            id: `course_${now}_${Math.floor(Math.random() * 1000)}`,
            title: message.payload.title.trim(),
            colorHex: message.payload.colorHex,
            glossaryHint: message.payload.glossaryHint ?? '',
            createdAt: now,
            updatedAt: now,
          };
          this.courses = [created, ...this.courses];
          this.activeCourseId = created.id;
          this.activeLectureId = null;
        }
        this.emitHydrate(reqId);
        break;
      }
      case 'DeleteCourse':
        for (const l of this.lectures) {
          if (l.courseId === message.payload.courseId) {
            this.blocksByLecture.delete(l.id);
            this.qaByLecture.delete(l.id);
            this.importedAudioBlobs.delete(l.id);
          }
        }
        this.lectures = this.lectures.filter((l) => l.courseId !== message.payload.courseId);
        this.courses = this.courses.filter((c) => c.id !== message.payload.courseId);
        if (this.activeCourseId === message.payload.courseId) {
          this.activeCourseId = this.courses[0]?.id ?? null;
          this.activeLectureId = this.lectures.find((l) => l.courseId === this.activeCourseId)?.id ?? null;
        }
        this.emitHydrate(reqId);
        break;
      case 'SelectLecture': {
        const target = this.lectures.find((l) => l.id === message.payload.lectureId);
        if (target) {
          this.activeCourseId = target.courseId;
          this.activeLectureId = target.id;
          this.emitHydrate(reqId);
        }
        break;
      }
      case 'DeleteLecture':
        this.lectures = this.lectures.filter((l) => l.id !== message.payload.lectureId);
        this.blocksByLecture.delete(message.payload.lectureId);
        this.qaByLecture.delete(message.payload.lectureId);
        this.importedAudioBlobs.delete(message.payload.lectureId);
        if (this.activeLectureId === message.payload.lectureId) {
          this.activeLectureId = this.lectures.find((l) => l.courseId === this.activeCourseId)?.id ?? null;
        }
        this.emitHydrate(reqId);
        break;
      case 'StartLecture': {
        const now = Date.now();
        const count = this.lectures.filter((l) => l.courseId === message.payload.courseId).length;
        const lecture: Lecture = {
          id: `lec_${now}_${Math.floor(Math.random() * 1000)}`,
          courseId: message.payload.courseId,
          title: message.payload.title?.trim() || `Lecture ${count + 1}`,
          startedAt: now,
          endedAt: null,
          durationMs: 0,
          audioPath: `lecture_${now}.ogg`,
          status: 'RECORDING',
        };
        this.lectures = [lecture, ...this.lectures];
        this.activeCourseId = message.payload.courseId;
        this.activeLectureId = lecture.id;
        this.blocksByLecture.set(lecture.id, []);
        this.playback = { ...this.playback, lectureId: null, positionMs: 0, durationMs: 0, isPlaying: false };
        this.stopPlaybackTimer();
        this.audioStatus = { lectureId: lecture.id, captureState: 'RECORDING', elapsedMs: 0, rmsDb: -22, pendingChunks: 0, isSilenced: false };
        this.liveStep = 0;
        this.emitHydrate(reqId);
        this.emitPlayback();
        this.emitAudioStatus();
        this.startLiveSimulation(lecture.id);
        break;
      }
      case 'PauseLecture':
        this.updateLectureStatus(message.payload.lectureId, 'PAUSED');
        this.audioStatus = { ...this.audioStatus, lectureId: message.payload.lectureId, captureState: 'PAUSED', rmsDb: -60 };
        this.stopLiveSimulation();
        this.emitAudioStatus();
        this.emitHydrate(null);
        break;
      case 'ResumeLecture':
        this.updateLectureStatus(message.payload.lectureId, 'RECORDING');
        this.audioStatus = { ...this.audioStatus, lectureId: message.payload.lectureId, captureState: 'RECORDING', rmsDb: -20, isSilenced: false };
        this.emitAudioStatus();
        this.emitHydrate(null);
        this.startLiveSimulation(message.payload.lectureId);
        break;
      case 'StopLecture': {
        this.stopLiveSimulation();
        const now = Date.now();
        this.lectures = this.lectures.map((l) =>
          l.id === message.payload.lectureId
            ? { ...l, status: 'COMPLETED', endedAt: now, durationMs: Math.max(l.durationMs, this.audioStatus.elapsedMs || 60_000) }
            : l,
        );
        this.audioStatus = createIdleAudioStatus();
        this.emitAudioStatus();
        this.emitHydrate(null);
        break;
      }
      case 'UserEditBlock': {
        const list = this.blocksByLecture.get(message.payload.lectureId) ?? [];
        const target = list.find((b) => b.id === message.payload.blockId);
        if (target) {
          const updated: NoteBlock = {
            ...target,
            type: message.payload.type ?? target.type,
            contentMd: message.payload.contentMd,
            codeLang: message.payload.codeLang !== undefined ? message.payload.codeLang : target.codeLang,
            status: 'user_locked',
            revision: target.revision + 1,
            updatedAt: Date.now(),
          };
          this.blocksByLecture.set(message.payload.lectureId, list.map((b) => (b.id === updated.id ? updated : b)));
          this.revision += 1;
          this.emitPatch(message.payload.lectureId, [{ type: 'update', block: updated }]);
        }
        break;
      }
      case 'UserCreateBlock': {
        const list = [...(this.blocksByLecture.get(message.payload.lectureId) ?? [])];
        const now = Date.now();
        const created = makeMockBlock(
          `blk_${now}_${Math.floor(Math.random() * 1000)}`,
          message.payload.lectureId,
          `u${now}`,
          message.payload.type,
          message.payload.contentMd,
          this.audioStatus.elapsedMs,
          this.audioStatus.elapsedMs + 2000,
          now,
          { codeLang: message.payload.codeLang ?? null, calloutKind: message.payload.calloutKind ?? null, status: 'user_locked' },
        );
        const idx = message.payload.afterBlockId ? list.findIndex((b) => b.id === message.payload.afterBlockId) : -1;
        if (idx >= 0) list.splice(idx + 1, 0, created);
        else list.push(created);
        this.blocksByLecture.set(message.payload.lectureId, list);
        this.revision += 1;
        this.emitPatch(message.payload.lectureId, [{ type: 'insert', block: created, afterBlockId: message.payload.afterBlockId ?? null }]);
        break;
      }
      case 'UserDeleteBlock': {
        const list = this.blocksByLecture.get(message.payload.lectureId) ?? [];
        this.blocksByLecture.set(message.payload.lectureId, list.filter((b) => b.id !== message.payload.blockId));
        this.revision += 1;
        this.emitPatch(message.payload.lectureId, [{ type: 'retract', blockId: message.payload.blockId }]);
        break;
      }
      case 'SeekAudio': {
        const lec = this.lectures.find((l) => l.id === message.payload.lectureId);
        const duration = Math.max(lec?.durationMs ?? 300_000, message.payload.positionMs + 10_000);
        this.playback = {
          lectureId: message.payload.lectureId,
          positionMs: Math.max(0, Math.min(message.payload.positionMs, duration)),
          durationMs: duration,
          isPlaying: true,
          speed: this.playback.speed,
        };
        this.emitPlayback();
        this.startPlaybackTimer();
        break;
      }
      case 'TogglePlayPause': {
        if (message.payload.lectureId === null) {
          this.stopPlaybackTimer();
          this.playback = { ...this.playback, lectureId: null, isPlaying: false };
          this.emitPlayback();
          break;
        }
        const targetId = message.payload.lectureId ?? this.playback.lectureId ?? this.activeLectureId;
        if (!targetId) break;
        const lec = this.lectures.find((l) => l.id === targetId);
        const duration = Math.max(lec?.durationMs ?? 300_000, this.playback.durationMs || 300_000);
        const nextPlaying = !this.playback.isPlaying;
        this.playback = { ...this.playback, lectureId: targetId, durationMs: duration, isPlaying: nextPlaying };
        if (nextPlaying) this.startPlaybackTimer();
        else this.stopPlaybackTimer();
        this.emitPlayback();
        break;
      }
      case 'SetPlaybackSpeed':
        this.playback = { ...this.playback, speed: message.payload.speed };
        this.emitPlayback();
        break;
      case 'SearchQuery': {
        const foldedQuery = foldVietnamese(message.payload.query.trim());
        const hits: SearchHit[] = [];
        if (foldedQuery.length > 0) {
          for (const lecture of this.lectures) {
            const course = this.courses.find((c) => c.id === lecture.courseId);
            for (const block of this.blocksByLecture.get(lecture.id) ?? []) {
              if (block.status !== 'retracted' && foldVietnamese(block.contentMd).includes(foldedQuery)) {
                hits.push({
                  blockId: block.id,
                  lectureId: lecture.id,
                  courseId: lecture.courseId,
                  lectureTitle: lecture.title,
                  courseTitle: course?.title ?? '',
                  blockType: block.type,
                  snippet: block.contentMd.slice(0, 140),
                  audioStartMs: block.audioStartMs,
                  rank: -1.0,
                });
              }
            }
          }
        }
        this.emit({ type: 'SearchResults', requestId: reqId, payload: { query: message.payload.query, hits } });
        break;
      }
      case 'SaveSettings':
        this.settings = { ...message.payload.settings };
        this.emitHydrate(reqId);
        break;
      case 'TestConnection': {
        const target = message.payload.settings ?? this.settings;
        const url = target.baseUrl.trim();
        const looksValid =
          url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost') || url.startsWith('https://');
        const payload =
          !looksValid || url.includes('invalid')
            ? { ok: false, latencyMs: 0, model: target.liveModel, error: 'Could not reach server. Check the address or Wi-Fi.' }
            : !target.apiKey.trim()
              ? { ok: false, latencyMs: 0, model: target.liveModel, error: 'Invalid access key.' }
              : { ok: true, latencyMs: 2100, model: target.liveModel, error: null };
        this.emit({ type: 'TestConnectionResult', requestId: reqId, payload });
        break;
      }
      case 'SetTheme':
        this.settings = { ...this.settings, theme: message.payload.theme };
        this.emitHydrate(reqId);
        break;
      case 'ExportMarkdown': {
        const blocks = this.blocksByLecture.get(message.payload.lectureId) ?? [];
        const text = blocks.filter((b) => b.status !== 'retracted').map((b) => b.contentMd).join('\n\n');
        if (message.payload.mode === 'clipboard' && this.win?.navigator?.clipboard?.writeText) {
          void this.win.navigator.clipboard.writeText(text).catch(() => {});
        }
        this.emit({
          type: 'ExportResult',
          requestId: reqId,
          payload: { ok: true, mode: message.payload.mode, message: message.payload.mode === 'clipboard' ? 'Copied' : 'Saved' },
        });
        break;
      }
      case 'SaveAnchor':
        break;
      case 'RequestPermissions': {
        const k = message.payload.kind;
        if (k === 'microphone' || k === 'all') this.permissions.microphoneGranted = true;
        if (k === 'notifications' || k === 'all') this.permissions.notificationsGranted = true;
        if (k === 'battery' || k === 'all') this.permissions.batteryUnrestricted = true;
        this.permissions = { ...this.permissions };
        this.emitHydrate(reqId);
        break;
      }
    }
  }

  subscribe(listener: (message: KotlinToWebMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (!this.disposed) return;
    this.disposed = false;
    if (this.autoInstallHook && this.win) this.installWindowHook(this.win);
  }

  dispose(): void {
    this.disposed = true;
    this.stopLiveSimulation();
    this.stopPlaybackTimer();
    this.listeners.clear();
  }

  private applyDemoDataset(): void {
    const demo = createDemoDataset();
    this.courses = demo.courses;
    this.lectures = demo.lectures;
    this.blocksByLecture = demo.blocksByLecture;
    this.activeCourseId = demo.courses[0]?.id ?? null;
    this.activeLectureId = demo.lectures[0]?.id ?? null;
  }

  private updateLectureStatus(lectureId: string, status: Lecture['status']): void {
    this.lectures = this.lectures.map((l) => (l.id === lectureId ? { ...l, status } : l));
  }

  private startLiveSimulation(lectureId: string): void {
    this.stopLiveSimulation();
    this.liveTimer = setInterval(() => {
      if (this.disposed || this.audioStatus.captureState !== 'RECORDING') return;
      this.liveStep += 1;
      const elapsedMs = this.liveStep * 1000;
      this.audioStatus = { ...this.audioStatus, elapsedMs, rmsDb: -19 + ((this.liveStep % 4) - 2) * 3 };
      this.emitAudioStatus();

      if (this.liveStep === 1) {
        this.emit({
          type: 'LiveTranscript',
          requestId: null,
          payload: { lectureId, text: 'Hôm nay chúng ta học về thuật toán tìm kiếm nhị phân và độ phức tạp...', timestampMs: elapsedMs },
        });
        const heading = makeMockBlock(`live_b1_${lectureId}`, lectureId, 'a0', 'h1', 'Binary Search & Complexity', 0, 1000, Date.now(), { status: 'draft' });
        this.blocksByLecture.set(lectureId, [...(this.blocksByLecture.get(lectureId) ?? []), heading]);
        this.revision += 1;
        this.emitPatch(lectureId, [{ type: 'insert', block: heading, afterBlockId: null }]);
      } else if (this.liveStep === 2) {
        this.emit({
          type: 'LiveTranscript',
          requestId: null,
          payload: { lectureId, text: '...so the time complexity stays O(log n) on sorted arrays...', timestampMs: elapsedMs },
        });
        const para = makeMockBlock(`live_b2_${lectureId}`, lectureId, 'a1', 'paragraph', 'Binary search halves the search space on every comparison: $T(n) = O(\\log n)$.', 1000, 2000, Date.now(), { status: 'draft' });
        this.blocksByLecture.set(lectureId, [...(this.blocksByLecture.get(lectureId) ?? []), para]);
        this.revision += 1;
        this.emitPatch(lectureId, [{ type: 'insert', block: para, afterBlockId: `live_b1_${lectureId}` }]);
      }
    }, 1000);
  }

  private stopLiveSimulation(): void {
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
  }

  private startPlaybackTimer(): void {
    this.stopPlaybackTimer();
    this.playbackTimer = setInterval(() => {
      if (this.disposed || !this.playback.isPlaying) return;
      const nextPos = this.playback.positionMs + Math.round(250 * this.playback.speed);
      if (nextPos >= this.playback.durationMs) {
        this.playback = { ...this.playback, positionMs: this.playback.durationMs, isPlaying: false };
        this.stopPlaybackTimer();
      } else {
        this.playback = { ...this.playback, positionMs: nextPos };
      }
      this.emitPlayback();
    }, 250);
  }

  private stopPlaybackTimer(): void {
    if (this.playbackTimer) clearInterval(this.playbackTimer);
    this.playbackTimer = null;
  }

  private emitHydrate(requestId: string | null): void {
    const blocks = this.activeLectureId ? [...(this.blocksByLecture.get(this.activeLectureId) ?? [])] : [];
    const payload: HydrateStatePayload = {
      courses: [...this.courses],
      activeCourseId: this.activeCourseId,
      lectures: [...this.lectures],
      activeLectureId: this.activeLectureId,
      blocks,
      revision: this.revision,
      theme: this.settings.theme,
      settings: { ...this.settings },
      audioStatus: { ...this.audioStatus },
      permissions: { ...this.permissions },
    };
    this.emit({ type: 'HydrateState', requestId, payload });
  }

  private emitPatch(lectureId: string, mutations: BlockDelta[]): void {
    this.emit({ type: 'ApplyPatchOps', requestId: null, payload: { lectureId, revision: this.revision, mutations } });
  }

  private emitAudioStatus(): void {
    this.emit({ type: 'AudioStatus', requestId: null, payload: { ...this.audioStatus } });
  }

  private emitPlayback(): void {
    this.emit({ type: 'PlaybackProgress', requestId: null, payload: { ...this.playback } });
  }

  private emit(message: KotlinToWebMessage): void {
    for (const listener of this.listeners) listener(message);
  }

  private installWindowHook(win: Window): void {
    const hook: BrowserMockHook = {
      pushKotlinMessage: (raw: unknown) => {
        const parsed = parseKotlinMessage(raw);
        if (!parsed) return false;
        if (parsed.type === 'HydrateState') {
          this.courses = [...parsed.payload.courses];
          this.activeCourseId = parsed.payload.activeCourseId;
          this.lectures = [...parsed.payload.lectures];
          this.activeLectureId = parsed.payload.activeLectureId;
          if (parsed.payload.activeLectureId) {
            this.blocksByLecture.set(parsed.payload.activeLectureId, [...parsed.payload.blocks]);
          }
          this.revision = parsed.payload.revision;
          this.settings = { ...parsed.payload.settings };
          this.audioStatus = { ...parsed.payload.audioStatus };
          this.permissions = { ...parsed.payload.permissions };
        }
        this.emit(parsed);
        return true;
      },
      resetEmptyState: () => {
        this.stopLiveSimulation();
        this.stopPlaybackTimer();
        this.courses = [];
        this.lectures = [];
        this.blocksByLecture.clear();
        this.qaByLecture.clear();
        this.importedAudioBlobs.clear();
        this.activeCourseId = null;
        this.activeLectureId = null;
        this.revision = 0;
        this.audioStatus = createIdleAudioStatus();
        this.playback = { lectureId: null, positionMs: 0, durationMs: 0, isPlaying: false, speed: 1.0 };
        this.emitHydrate(null);
      },
      seedDemoWorkspace: () => {
        this.stopLiveSimulation();
        this.stopPlaybackTimer();
        this.qaByLecture.clear();
        this.applyDemoDataset();
        this.audioStatus = createIdleAudioStatus();
        this.emitHydrate(null);
      },
      setOfflineQueue: (pendingChunks: number, online = pendingChunks === 0) => {
        this.audioStatus = { ...this.audioStatus, pendingChunks };
        if (this.win) this.win.dispatchEvent(new Event(online ? 'online' : 'offline'));
        this.emitAudioStatus();
      },
      setMicSilenced: (silenced: boolean) => {
        this.audioStatus = {
          ...this.audioStatus,
          isSilenced: silenced,
          captureState: silenced ? 'PAUSED' : this.audioStatus.captureState,
        };
        this.emitAudioStatus();
      },
      setPermissions: (partial: Partial<PermissionStatus>) => {
        this.permissions = { ...this.permissions, ...partial };
        this.emitHydrate(null);
      },
    };
    (win as unknown as { __keyleafMock: BrowserMockHook }).__keyleafMock = hook;
  }
}

export function isDarkTheme(theme: AppTheme): boolean {
  return theme === 'dark';
}
