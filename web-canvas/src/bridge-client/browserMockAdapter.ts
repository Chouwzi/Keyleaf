import type { TransportPort } from './transport';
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
  return input
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function createDemoDataset(): {
  courses: Course[];
  lectures: Lecture[];
  blocksByLecture: Map<string, NoteBlock[]>;
} {
  const now = Date.now();
  const c1: Course = {
    id: 'course_dsa',
    title: 'Data Structures & Algorithms',
    colorHex: '#2563EB',
    glossaryHint: 'AVL tree, Red-Black Tree, Big-O, std::vector, đường đi',
    createdAt: now - 86_400_000 * 7,
    updatedAt: now - 3_600_000,
  };
  const c2: Course = {
    id: 'course_os',
    title: 'Operating Systems',
    colorHex: '#0F766E',
    glossaryHint: 'scheduler, mutex, virtual memory, page fault',
    createdAt: now - 86_400_000 * 5,
    updatedAt: now - 7_200_000,
  };
  const c3: Course = {
    id: 'course_eng',
    title: 'Academic English',
    colorHex: '#B45309',
    glossaryHint: 'thesis statement, synthesis, cohesion',
    createdAt: now - 86_400_000 * 3,
    updatedAt: now - 10_800_000,
  };

  const l1: Lecture = {
    id: 'lec_avl',
    courseId: c1.id,
    title: 'Balanced Search Trees & Graph Paths',
    startedAt: now - 3_600_000,
    endedAt: now - 480_000,
    durationMs: 3_120_000,
    audioPath: 'lecture_avl.ogg',
    status: 'COMPLETED',
  };
  const l2: Lecture = {
    id: 'lec_sched',
    courseId: c2.id,
    title: 'Process Scheduling & Locks',
    startedAt: now - 7_200_000,
    endedAt: now - 4_200_000,
    durationMs: 2_700_000,
    audioPath: 'lecture_sched.ogg',
    status: 'COMPLETED',
  };

  const b = (
    id: string,
    lectureId: string,
    sortKey: string,
    type: NoteBlock['type'],
    contentMd: string,
    audioStartMs: number,
    audioEndMs: number,
    extra: Partial<NoteBlock> = {},
  ): NoteBlock => ({
    id,
    lectureId,
    sortKey,
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs,
    audioEndMs,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: now,
    ...extra,
  });

  const avlBlocks: NoteBlock[] = [
    b('blk_1', l1.id, 'a0', 'h1', 'Balanced Search Trees & Shortest Paths', 0, 14_000),
    b(
      'blk_2',
      l1.id,
      'a1',
      'paragraph',
      'Trong bài giảng hôm nay, chúng ta phân tích **AVL Tree** và thuật toán tìm **đường đi ngắn nhất** với `std::vector`. Xem thêm tài liệu [CLRS Reference](https://example.edu/clrs) với độ phức tạp $O(\\log n)$.',
      14_000,
      42_000,
    ),
    b('blk_3', l1.id, 'a2', 'h2', 'Rotation & Height Balance', 42_000, 68_000),
    b(
      'blk_4',
      l1.id,
      'a3',
      'callout',
      'An AVL node keeps balance factor $\\in \\{-1, 0, 1\\}$ after every insertion.',
      68_000,
      95_000,
      { calloutKind: 'definition' },
    ),
    b(
      'blk_5',
      l1.id,
      'a4',
      'bullet',
      'Single right rotation fixes LL imbalance\nDouble left-right rotation fixes LR imbalance',
      95_000,
      125_000,
    ),
    b(
      'blk_6',
      l1.id,
      'a5',
      'numbered',
      'Compute node height difference\nApply single or double rotation\nUpdate parent height',
      125_000,
      155_000,
    ),
    b('blk_7', l1.id, 'a6', 'math', 'T(n) = O(\\log n) \\quad \\text{for search, insert, delete}', 155_000, 190_000),
    b(
      'blk_8',
      l1.id,
      'a7',
      'code',
      'int height(Node* n) {\n  return n ? n->height : 0;\n}',
      190_000,
      235_000,
      { codeLang: 'cpp' },
    ),
    b(
      'blk_9',
      l1.id,
      'a8',
      'callout',
      'Expect one tracing question comparing AVL rotations and Red-Black recoloring.',
      235_000,
      270_000,
      { calloutKind: 'exam_tip' },
    ),
    b('blk_10', l1.id, 'a9', 'divider', '', 270_000, 275_000),
    b(
      'blk_11',
      l1.id,
      'b0',
      'audio_bookmark',
      'Lecturer sketched board example for LR rotation.',
      275_000,
      305_000,
    ),
  ];

  const schedBlocks: NoteBlock[] = [
    b('blk_os_1', l2.id, 'a0', 'h1', 'CPU Scheduling Fundamentals', 0, 15_000),
    b(
      'blk_os_2',
      l2.id,
      'a1',
      'code',
      'def round_robin(queue, quantum=4):\n    return [task for task in queue]',
      15_000,
      45_000,
      { codeLang: 'python' },
    ),
  ];

  return {
    courses: [c1, c2, c3],
    lectures: [l1, l2],
    blocksByLecture: new Map<string, NoteBlock[]>([
      [l1.id, avlBlocks],
      [l2.id, schedBlocks],
    ]),
  };
}

export class BrowserMockAdapter implements TransportPort {
  private readonly win: Window | undefined;
  private readonly listeners = new Set<(message: KotlinToWebMessage) => void>();
  private courses: Course[] = [];
  private activeCourseId: string | null = null;
  private lectures: Lecture[] = [];
  private activeLectureId: string | null = null;
  private blocksByLecture = new Map<string, NoteBlock[]>();
  private revision = 1;
  private settings: AppSettings = { ...DEFAULT_SETTINGS };
  private permissions: PermissionStatus = {
    microphoneGranted: true,
    notificationsGranted: true,
    batteryUnrestricted: true,
  };
  private audioStatus: AudioStatusPayload = {
    lectureId: null,
    captureState: 'IDLE',
    elapsedMs: 0,
    rmsDb: -54,
    pendingChunks: 0,
    isSilenced: false,
  };
  private playback: PlaybackProgress = {
    lectureId: null,
    positionMs: 0,
    durationMs: 0,
    isPlaying: false,
    speed: 1.0,
  };
  private liveTimer: ReturnType<typeof setInterval> | null = null;
  private playbackTimer: ReturnType<typeof setInterval> | null = null;
  private liveStep = 0;
  private disposed = false;
  private readonly autoInstallHook: boolean;

  constructor(options: BrowserMockAdapterOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.autoInstallHook = options.autoInstallHook !== false;
    const shouldSeed =
      options.seedDemo ??
      Boolean(this.win?.location?.search && this.win.location.search.includes('demo=1'));
    if (shouldSeed) {
      this.applyDemoDataset();
    }
    if (this.autoInstallHook && this.win) {
      this.installWindowHook(this.win);
    }
  }

  send(message: WebToKotlinMessage): void {
    if (this.disposed) return;

    switch (message.type) {
      case 'Ready': {
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'SelectCourse': {
        this.activeCourseId = message.payload.courseId;
        const courseLectures = this.lectures.filter((l) => l.courseId === this.activeCourseId);
        this.activeLectureId = courseLectures[0]?.id ?? null;
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'SaveCourse': {
        const now = Date.now();
        const existingIdx = message.payload.id
          ? this.courses.findIndex((c) => c.id === message.payload.id)
          : -1;
        if (existingIdx >= 0) {
          const prev = this.courses[existingIdx]!;
          this.courses[existingIdx] = {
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
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'DeleteCourse': {
        const removedLectureIds = new Set(
          this.lectures.filter((l) => l.courseId === message.payload.courseId).map((l) => l.id),
        );
        for (const id of removedLectureIds) {
          this.blocksByLecture.delete(id);
        }
        this.lectures = this.lectures.filter((l) => l.courseId !== message.payload.courseId);
        this.courses = this.courses.filter((c) => c.id !== message.payload.courseId);
        if (this.activeCourseId === message.payload.courseId) {
          this.activeCourseId = this.courses[0]?.id ?? null;
          const nextLec = this.lectures.find((l) => l.courseId === this.activeCourseId);
          this.activeLectureId = nextLec?.id ?? null;
        }
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'SelectLecture': {
        const target = this.lectures.find((l) => l.id === message.payload.lectureId);
        if (target) {
          this.activeCourseId = target.courseId;
          this.activeLectureId = target.id;
          this.emitHydrate(message.requestId ?? null);
        }
        break;
      }
      case 'DeleteLecture': {
        this.lectures = this.lectures.filter((l) => l.id !== message.payload.lectureId);
        this.blocksByLecture.delete(message.payload.lectureId);
        if (this.activeLectureId === message.payload.lectureId) {
          const fallback = this.lectures.find((l) => l.courseId === this.activeCourseId);
          this.activeLectureId = fallback?.id ?? null;
        }
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'StartLecture': {
        const now = Date.now();
        const courseLectures = this.lectures.filter((l) => l.courseId === message.payload.courseId);
        const lecture: Lecture = {
          id: `lec_${now}_${Math.floor(Math.random() * 1000)}`,
          courseId: message.payload.courseId,
          title: message.payload.title?.trim() || `Lecture ${courseLectures.length + 1}`,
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
        this.playback = {
          lectureId: null,
          positionMs: 0,
          durationMs: 0,
          isPlaying: false,
          speed: this.playback.speed,
        };
        this.stopPlaybackTimer();
        this.audioStatus = {
          lectureId: lecture.id,
          captureState: 'RECORDING',
          elapsedMs: 0,
          rmsDb: -22,
          pendingChunks: 0,
          isSilenced: false,
        };
        this.liveStep = 0;
        this.emitHydrate(message.requestId ?? null);
        this.emitPlayback();
        this.emitAudioStatus();
        this.startLiveSimulation(lecture.id);
        break;
      }
      case 'PauseLecture': {
        this.updateLectureStatus(message.payload.lectureId, 'PAUSED');
        this.audioStatus = {
          ...this.audioStatus,
          lectureId: message.payload.lectureId,
          captureState: 'PAUSED',
          rmsDb: -60,
        };
        this.stopLiveSimulation();
        this.emitAudioStatus();
        this.emitHydrate(null);
        break;
      }
      case 'ResumeLecture': {
        this.updateLectureStatus(message.payload.lectureId, 'RECORDING');
        this.audioStatus = {
          ...this.audioStatus,
          lectureId: message.payload.lectureId,
          captureState: 'RECORDING',
          rmsDb: -20,
          isSilenced: false,
        };
        this.emitAudioStatus();
        this.emitHydrate(null);
        this.startLiveSimulation(message.payload.lectureId);
        break;
      }
      case 'StopLecture': {
        this.stopLiveSimulation();
        const now = Date.now();
        this.lectures = this.lectures.map((l) =>
          l.id === message.payload.lectureId
            ? {
                ...l,
                status: 'COMPLETED',
                endedAt: now,
                durationMs: Math.max(l.durationMs, this.audioStatus.elapsedMs || 60_000),
              }
            : l,
        );
        this.audioStatus = {
          lectureId: null,
          captureState: 'IDLE',
          elapsedMs: 0,
          rmsDb: -60,
          pendingChunks: 0,
          isSilenced: false,
        };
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
            codeLang:
              message.payload.codeLang !== undefined ? message.payload.codeLang : target.codeLang,
            status: 'user_locked',
            revision: target.revision + 1,
            updatedAt: Date.now(),
          };
          this.blocksByLecture.set(
            message.payload.lectureId,
            list.map((b) => (b.id === updated.id ? updated : b)),
          );
          this.revision += 1;
          this.emit({
            type: 'ApplyPatchOps',
            requestId: null,
            payload: {
              lectureId: message.payload.lectureId,
              revision: this.revision,
              mutations: [{ type: 'update', block: updated }],
            },
          });
        }
        break;
      }
      case 'UserCreateBlock': {
        const list = [...(this.blocksByLecture.get(message.payload.lectureId) ?? [])];
        const now = Date.now();
        const created: NoteBlock = {
          id: `blk_${now}_${Math.floor(Math.random() * 1000)}`,
          lectureId: message.payload.lectureId,
          sortKey: `u${now}`,
          type: message.payload.type,
          contentMd: message.payload.contentMd,
          codeLang: message.payload.codeLang ?? null,
          calloutKind: message.payload.calloutKind ?? null,
          audioStartMs: this.audioStatus.elapsedMs,
          audioEndMs: this.audioStatus.elapsedMs + 2000,
          status: 'user_locked',
          supersededBy: null,
          revision: 1,
          updatedAt: now,
        };
        if (message.payload.afterBlockId) {
          const idx = list.findIndex((b) => b.id === message.payload.afterBlockId);
          if (idx >= 0) {
            list.splice(idx + 1, 0, created);
          } else {
            list.push(created);
          }
        } else {
          list.push(created);
        }
        this.blocksByLecture.set(message.payload.lectureId, list);
        this.revision += 1;
        this.emit({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: message.payload.lectureId,
            revision: this.revision,
            mutations: [
              {
                type: 'insert',
                block: created,
                afterBlockId: message.payload.afterBlockId ?? null,
              },
            ],
          },
        });
        break;
      }
      case 'UserDeleteBlock': {
        const list = this.blocksByLecture.get(message.payload.lectureId) ?? [];
        this.blocksByLecture.set(
          message.payload.lectureId,
          list.filter((b) => b.id !== message.payload.blockId),
        );
        this.revision += 1;
        this.emit({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: message.payload.lectureId,
            revision: this.revision,
            mutations: [{ type: 'retract', blockId: message.payload.blockId }],
          },
        });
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
          this.playback = {
            ...this.playback,
            lectureId: null,
            isPlaying: false,
          };
          this.emitPlayback();
          break;
        }
        const targetLectureId = message.payload.lectureId ?? this.playback.lectureId ?? this.activeLectureId;
        if (!targetLectureId) break;
        const lec = this.lectures.find((l) => l.id === targetLectureId);
        const duration = Math.max(lec?.durationMs ?? 300_000, this.playback.durationMs || 300_000);
        const nextPlaying = !this.playback.isPlaying;
        this.playback = {
          lectureId: targetLectureId,
          positionMs: this.playback.positionMs,
          durationMs: duration,
          isPlaying: nextPlaying,
          speed: this.playback.speed,
        };
        if (nextPlaying) {
          this.startPlaybackTimer();
        } else {
          this.stopPlaybackTimer();
        }
        this.emitPlayback();
        break;
      }
      case 'SetPlaybackSpeed': {
        this.playback = { ...this.playback, speed: message.payload.speed };
        this.emitPlayback();
        break;
      }
      case 'SearchQuery': {
        const raw = message.payload.query.trim();
        const foldedQuery = foldVietnamese(raw);
        const hits: SearchHit[] = [];
        if (foldedQuery.length > 0) {
          for (const lecture of this.lectures) {
            const course = this.courses.find((c) => c.id === lecture.courseId);
            const blocks = this.blocksByLecture.get(lecture.id) ?? [];
            for (const block of blocks) {
              if (block.status === 'retracted') continue;
              const foldedContent = foldVietnamese(block.contentMd);
              if (foldedContent.includes(foldedQuery)) {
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
        this.emit({
          type: 'SearchResults',
          requestId: message.requestId ?? null,
          payload: { query: message.payload.query, hits },
        });
        break;
      }
      case 'SaveSettings': {
        this.settings = { ...message.payload.settings };
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'TestConnection': {
        const target = message.payload.settings ?? this.settings;
        const url = target.baseUrl.trim();
        const looksValid =
          url.startsWith('http://127.0.0.1') ||
          url.startsWith('http://localhost') ||
          url.startsWith('https://');
        if (!looksValid || url.includes('invalid')) {
          this.emit({
            type: 'TestConnectionResult',
            requestId: message.requestId ?? null,
            payload: {
              ok: false,
              latencyMs: 0,
              model: target.liveModel,
              error: 'Could not reach server. Check the address or Wi-Fi.',
            },
          });
        } else if (!target.apiKey.trim()) {
          this.emit({
            type: 'TestConnectionResult',
            requestId: message.requestId ?? null,
            payload: {
              ok: false,
              latencyMs: 0,
              model: target.liveModel,
              error: 'Invalid access key.',
            },
          });
        } else {
          this.emit({
            type: 'TestConnectionResult',
            requestId: message.requestId ?? null,
            payload: {
              ok: true,
              latencyMs: 2100,
              model: target.liveModel,
              error: null,
            },
          });
        }
        break;
      }
      case 'SetTheme': {
        this.settings = { ...this.settings, theme: message.payload.theme };
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'ExportMarkdown': {
        const blocks = this.blocksByLecture.get(message.payload.lectureId) ?? [];
        const text = blocks
          .filter((b) => b.status !== 'retracted')
          .map((b) => b.contentMd)
          .join('\n\n');
        if (message.payload.mode === 'clipboard' && this.win?.navigator?.clipboard?.writeText) {
          void this.win.navigator.clipboard.writeText(text).catch(() => {});
        }
        this.emit({
          type: 'ExportResult',
          requestId: message.requestId ?? null,
          payload: {
            ok: true,
            mode: message.payload.mode,
            message: message.payload.mode === 'clipboard' ? 'Copied' : 'Saved',
          },
        });
        break;
      }
      case 'SaveAnchor': {
        // Anchors are remembered silently by native shell
        break;
      }
      case 'RequestPermissions': {
        if (message.payload.kind === 'microphone' || message.payload.kind === 'all') {
          this.permissions = { ...this.permissions, microphoneGranted: true };
        }
        if (message.payload.kind === 'notifications' || message.payload.kind === 'all') {
          this.permissions = { ...this.permissions, notificationsGranted: true };
        }
        if (message.payload.kind === 'battery' || message.payload.kind === 'all') {
          this.permissions = { ...this.permissions, batteryUnrestricted: true };
        }
        this.emitHydrate(message.requestId ?? null);
        break;
      }
    }
  }

  subscribe(listener: (message: KotlinToWebMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (!this.disposed) return;
    this.disposed = false;
    if (this.autoInstallHook && this.win) {
      this.installWindowHook(this.win);
    }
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
      this.audioStatus = {
        ...this.audioStatus,
        elapsedMs,
        rmsDb: -19 + ((this.liveStep % 4) - 2) * 3,
      };
      this.emitAudioStatus();

      if (this.liveStep === 1) {
        this.emit({
          type: 'LiveTranscript',
          requestId: null,
          payload: {
            lectureId,
            text: 'Hôm nay chúng ta học về thuật toán tìm kiếm nhị phân và độ phức tạp...',
            timestampMs: elapsedMs,
          },
        });
        const heading: NoteBlock = {
          id: `live_b1_${lectureId}`,
          lectureId,
          sortKey: 'a0',
          type: 'h1',
          contentMd: 'Binary Search & Complexity',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'draft',
          supersededBy: null,
          revision: 1,
          updatedAt: Date.now(),
        };
        const list = [...(this.blocksByLecture.get(lectureId) ?? []), heading];
        this.blocksByLecture.set(lectureId, list);
        this.revision += 1;
        this.emitPatch(lectureId, [{ type: 'insert', block: heading, afterBlockId: null }]);
      } else if (this.liveStep === 2) {
        this.emit({
          type: 'LiveTranscript',
          requestId: null,
          payload: {
            lectureId,
            text: '...so the time complexity stays O(log n) on sorted arrays...',
            timestampMs: elapsedMs,
          },
        });
        const para: NoteBlock = {
          id: `live_b2_${lectureId}`,
          lectureId,
          sortKey: 'a1',
          type: 'paragraph',
          contentMd: 'Binary search halves the search space on every comparison: $T(n) = O(\\log n)$.',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 1000,
          audioEndMs: 2000,
          status: 'draft',
          supersededBy: null,
          revision: 1,
          updatedAt: Date.now(),
        };
        const list = [...(this.blocksByLecture.get(lectureId) ?? []), para];
        this.blocksByLecture.set(lectureId, list);
        this.revision += 1;
        this.emitPatch(lectureId, [
          { type: 'insert', block: para, afterBlockId: `live_b1_${lectureId}` },
        ]);
      }
    }, 1000);
  }

  private stopLiveSimulation(): void {
    if (this.liveTimer) {
      clearInterval(this.liveTimer);
      this.liveTimer = null;
    }
  }

  private startPlaybackTimer(): void {
    this.stopPlaybackTimer();
    this.playbackTimer = setInterval(() => {
      if (this.disposed || !this.playback.isPlaying) return;
      const nextPos = this.playback.positionMs + Math.round(250 * this.playback.speed);
      if (nextPos >= this.playback.durationMs) {
        this.playback = {
          ...this.playback,
          positionMs: this.playback.durationMs,
          isPlaying: false,
        };
        this.stopPlaybackTimer();
      } else {
        this.playback = { ...this.playback, positionMs: nextPos };
      }
      this.emitPlayback();
    }, 250);
  }

  private stopPlaybackTimer(): void {
    if (this.playbackTimer) {
      clearInterval(this.playbackTimer);
      this.playbackTimer = null;
    }
  }

  private emitHydrate(requestId: string | null): void {
    const blocks = this.activeLectureId
      ? [...(this.blocksByLecture.get(this.activeLectureId) ?? [])]
      : [];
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
    this.emit({
      type: 'ApplyPatchOps',
      requestId: null,
      payload: { lectureId, revision: this.revision, mutations },
    });
  }

  private emitAudioStatus(): void {
    this.emit({
      type: 'AudioStatus',
      requestId: null,
      payload: { ...this.audioStatus },
    });
  }

  private emitPlayback(): void {
    this.emit({
      type: 'PlaybackProgress',
      requestId: null,
      payload: { ...this.playback },
    });
  }

  private emit(message: KotlinToWebMessage): void {
    for (const listener of this.listeners) {
      listener(message);
    }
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
        this.activeCourseId = null;
        this.activeLectureId = null;
        this.revision = 0;
        this.audioStatus = {
          lectureId: null,
          captureState: 'IDLE',
          elapsedMs: 0,
          rmsDb: -60,
          pendingChunks: 0,
          isSilenced: false,
        };
        this.playback = {
          lectureId: null,
          positionMs: 0,
          durationMs: 0,
          isPlaying: false,
          speed: 1.0,
        };
        this.emitHydrate(null);
      },
      seedDemoWorkspace: () => {
        this.stopLiveSimulation();
        this.stopPlaybackTimer();
        this.applyDemoDataset();
        this.audioStatus = {
          lectureId: null,
          captureState: 'IDLE',
          elapsedMs: 0,
          rmsDb: -60,
          pendingChunks: 0,
          isSilenced: false,
        };
        this.emitHydrate(null);
      },
      setOfflineQueue: (pendingChunks: number, online = pendingChunks === 0) => {
        this.audioStatus = { ...this.audioStatus, pendingChunks };
        if (this.win) {
          this.win.dispatchEvent(new Event(online ? 'online' : 'offline'));
        }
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
    (win as unknown as { __voiceNoteMock: BrowserMockHook }).__voiceNoteMock = hook;
  }
}

export function isDarkTheme(theme: AppTheme): boolean {
  return theme === 'dark';
}
