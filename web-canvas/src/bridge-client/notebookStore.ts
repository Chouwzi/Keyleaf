import {
  FRACTIONAL_INDEX_ALPHABET,
  FRACTIONAL_INDEX_MID_CHAR,
  FRACTIONAL_INDEX_SOFT_MAX_LENGTH,
  FractionalIndex,
} from '../shared/fractionalIndex';
import { decodeMarkdownText, escapeMarkdownText } from '../shared/markdownText';
import { formatLectureMarkdown } from '../shared/noteFormatting';
import { filterPrivateNotesForExport, persistPrivateNoteDeltas, persistPrivateNoteLineage } from '../shared/notePrivacy';
import {
  DEFAULT_STUDIO_PREFERENCES,
  type AppTheme,
  type BlockDelta,
  type BlockType,
  type CalloutKind,
  type Course,
  type DocumentProjection,
  type EndpointConfig,
  type EndpointConfigPatch,
  type HostCapabilities,
  type Lecture,
  type NoteBlock,
  type QaTurn,
  type RefinementStatus,
  type SearchHit,
  type StudioPreferences,
  type StudioPreferencesPatch,
  type VaultProjection,
  type VaultStatus,
  type VerbatimTranscriptLine,
  type WriteOnlySecrets,
} from './hostLink';
import {
  DEFAULT_CONSOLIDATOR_MODEL,
  DEFAULT_LIVE_MODEL,
  type AppSettings,
} from './types';

export const NOTEBOOK_SCHEMA_VERSION = 3;

/** Schema version that introduced base-62 sort keys (never re-run on later bumps). */
export const BASE62_SORT_KEY_SCHEMA_VERSION = 2;

/** Maximum verbatim transcript lines retained per lecture (oldest lines roll off first). */
export const MAX_TRANSCRIPT_SEGMENTS_PER_LECTURE = 4000;
const MAX_TRANSCRIPT_SEGMENT_CHARS = 1200;
const MAX_TRANSCRIPT_DUPLICATE_WINDOW_MS = 3000;

const VALID_STYLES: ReadonlySet<string> = new Set(['auto', 'study', 'meeting', 'concise', 'custom']);
const VALID_DEPTHS: ReadonlySet<string> = new Set(['thorough', 'standard', 'off']);
const VALID_PACES: ReadonlySet<string> = new Set(['balanced', 'fast']);

export interface NotebookStoredSecrets {
  apiKey: string;
  cfAccessClientSecret: string;
}

/**
 * A persisted verbatim transcript line. Kept structurally identical to the
 * transport-facing `VerbatimTranscriptLine` so the UI can read it through
 * `HostRuntime` with zero conversions.
 */
export type NotebookTranscriptSegment = VerbatimTranscriptLine;

export type TranscriptSegmentsByLecture = Record<string, NotebookTranscriptSegment[]>;

/** Shared empty list so snapshot reads stay referentially stable for React subscribers. */
export const EMPTY_TRANSCRIPT_SEGMENTS: readonly NotebookTranscriptSegment[] = Object.freeze([]);

export interface NotebookPersistedSnapshot {
  schemaVersion: number;
  courses: Course[];
  lectures: Lecture[];
  blocksByLecture: Record<string, NoteBlock[]>;
  qaByLecture: Record<string, QaTurn[]>;
  transcriptsByLecture: TranscriptSegmentsByLecture;
  activeCourseId: string | null;
  activeLectureId: string | null;
  theme: AppTheme;
  endpoint: EndpointConfig;
  preferences: StudioPreferences;
  vaultStatus: VaultStatus;
  revision: number;
}

export interface NotebookPersistenceDefaults {
  endpoint: EndpointConfig;
  theme: AppTheme;
  preferences: StudioPreferences;
  secrets: NotebookStoredSecrets;
}

export interface NotebookPersistenceLoadResult {
  snapshot: NotebookPersistedSnapshot;
  secrets: NotebookStoredSecrets;
  needsSaveSnapshot?: boolean;
  needsSaveSecrets?: boolean;
}

export interface NotebookPersistenceAdapter {
  load(defaults: NotebookPersistenceDefaults): NotebookPersistenceLoadResult;
  saveSnapshot(snapshot: NotebookPersistedSnapshot): void;
  saveSecrets(secrets: NotebookStoredSecrets): void;
}

export interface NotebookStoreOptions {
  persistence?: NotebookPersistenceAdapter;
  defaultEndpoint?: Partial<EndpointConfig>;
  defaultSecrets?: Partial<NotebookStoredSecrets>;
  defaultTheme?: AppTheme;
  defaultPreferences?: StudioPreferencesPatch;
  seedDemo?: boolean;
  clock?: () => number;
}

function buildSearchSnippet(markdown: string): string {
  // Preserve whole entities so readers can remove formatting before decoding literal text.
  return markdown.length <= 140 ? markdown : markdown.slice(0, 140).replace(/&#\d{0,3}$/, '');
}

export function foldVietnameseText(input: string): string {
  return input
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function nextFractionalSortKey(lastKey: string | null): string {
  if (!lastKey) return FractionalIndex.initialKey();
  const next = FractionalIndex.between(lastKey, null, FRACTIONAL_INDEX_SOFT_MAX_LENGTH);
  if (next) return next;
  return lastKey.length < FRACTIONAL_INDEX_SOFT_MAX_LENGTH
    ? `${lastKey}${FRACTIONAL_INDEX_MID_CHAR}`
    : lastKey.slice(0, FRACTIONAL_INDEX_SOFT_MAX_LENGTH);
}

export function betweenSortKey(afterKey: string | null, beforeKey: string | null): string {
  if (!beforeKey) return nextFractionalSortKey(afterKey);
  if (!afterKey) {
    const candidate = FractionalIndex.between(null, beforeKey, FRACTIONAL_INDEX_SOFT_MAX_LENGTH);
    if (candidate) return candidate;
    const trimmed = beforeKey.slice(0, FRACTIONAL_INDEX_SOFT_MAX_LENGTH);
    for (let i = trimmed.length - 1; i >= 0; i -= 1) {
      const chIdx = FRACTIONAL_INDEX_ALPHABET.indexOf(trimmed[i]!);
      if (chIdx > 1) {
        return trimmed.slice(0, i) + FRACTIONAL_INDEX_ALPHABET[chIdx - 1]!;
      }
      if (chIdx === 1 && i + 2 <= FRACTIONAL_INDEX_SOFT_MAX_LENGTH) {
        return `${trimmed.slice(0, i)}0${FRACTIONAL_INDEX_MID_CHAR}`;
      }
    }
    return `${'0'.repeat(FRACTIONAL_INDEX_SOFT_MAX_LENGTH - 1)}1`;
  }
  return (
    FractionalIndex.between(afterKey, beforeKey, FRACTIONAL_INDEX_SOFT_MAX_LENGTH) ??
    afterKey.slice(0, FRACTIONAL_INDEX_SOFT_MAX_LENGTH)
  );
}

export function normalizeStudioPreferences(
  patch?: Partial<StudioPreferences> | null,
  base: StudioPreferences = DEFAULT_STUDIO_PREFERENCES,
): StudioPreferences {
  const src = patch ?? {};
  const micSensitivity =
    typeof src.micSensitivity === 'number' && Number.isFinite(src.micSensitivity)
      ? Math.min(100, Math.max(0, Math.round(src.micSensitivity)))
      : base.micSensitivity;
  return {
    summaryStyle: VALID_STYLES.has(String(src.summaryStyle))
      ? (src.summaryStyle as StudioPreferences['summaryStyle'])
      : base.summaryStyle,
    customSummaryPrompt:
      typeof src.customSummaryPrompt === 'string'
        ? src.customSummaryPrompt.slice(0, 600)
        : base.customSummaryPrompt,
    finalReviewDepth: VALID_DEPTHS.has(String(src.finalReviewDepth))
      ? (src.finalReviewDepth as StudioPreferences['finalReviewDepth'])
      : base.finalReviewDepth,
    capturePace: VALID_PACES.has(String(src.capturePace))
      ? (src.capturePace as StudioPreferences['capturePace'])
      : base.capturePace,
    micSensitivity,
    noiseSuppression:
      typeof src.noiseSuppression === 'boolean' ? src.noiseSuppression : base.noiseSuppression,
    autoRecordMeetings:
      typeof src.autoRecordMeetings === 'boolean'
        ? src.autoRecordMeetings
        : base.autoRecordMeetings,
    saveLocalAudioBackup:
      typeof src.saveLocalAudioBackup === 'boolean'
        ? src.saveLocalAudioBackup
        : base.saveLocalAudioBackup,
  };
}

export function migrateBlocksToBase62(
  blocksByLecture: Record<string, NoteBlock[]>,
): Record<string, NoteBlock[]> {
  const migrated: Record<string, NoteBlock[]> = {};
  for (const [lectureId, blocks] of Object.entries(blocksByLecture)) {
    if (!Array.isArray(blocks) || blocks.length === 0) {
      migrated[lectureId] = [];
      continue;
    }
    const keys = FractionalIndex.generateEvenKeys(blocks.length);
    migrated[lectureId] = blocks.map((block, index) => ({
      ...block,
      sortKey: keys[index]!,
    }));
  }
  return migrated;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Clamps a stored transcript time offset into a sane, ordered range. */
export function clampTranscriptMs(value: unknown): number {
  return isFiniteNonNegative(value) ? Math.floor(value) : 0;
}

/**
 * Normalizes a single stored transcript line, rejecting anything unusable so a
 * corrupted payload can never break reload or search.
 */
export function normalizeTranscriptSegment(raw: unknown): NotebookTranscriptSegment | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Partial<Record<keyof NotebookTranscriptSegment, unknown>>;
  const text = typeof src.text === 'string' ? src.text.replace(/\s+/g, ' ').trim() : '';
  if (!text) return null;
  const startMs = clampTranscriptMs(src.startMs);
  const endMs = Math.max(startMs, clampTranscriptMs(src.endMs));
  const speaker = typeof src.speaker === 'string' && src.speaker.trim().length > 0
    ? src.speaker.replace(/\s+/g, ' ').trim().slice(0, 80)
    : null;
  const id = typeof src.id === 'string' && src.id.trim().length > 0 ? src.id.trim() : null;
  if (!id) return null;
  const source = src.source === 'meet_caption' ? 'meet_caption' : 'live_audio';
  const lineId =
    typeof src.lineId === 'string' && src.lineId.trim().length > 0
      ? src.lineId.trim().slice(0, 80)
      : null;
  return {
    id,
    startMs,
    endMs,
    speaker,
    text: text.slice(0, MAX_TRANSCRIPT_SEGMENT_CHARS),
    source,
    ...(lineId ? { lineId } : {}),
  };
}

/** Normalizes the whole per-lecture transcript map from persisted storage. */
export function normalizeTranscriptsByLecture(raw: unknown): TranscriptSegmentsByLecture {
  const out: TranscriptSegmentsByLecture = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [lectureId, lines] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof lectureId !== 'string' || !lectureId.trim() || !Array.isArray(lines)) continue;
    const normalized: NotebookTranscriptSegment[] = [];
    const seenIds = new Set<string>();
    for (const line of lines) {
      const seg = normalizeTranscriptSegment(line);
      if (!seg || seenIds.has(seg.id)) continue;
      seenIds.add(seg.id);
      normalized.push(seg);
      if (normalized.length >= MAX_TRANSCRIPT_SEGMENTS_PER_LECTURE) break;
    }
    if (normalized.length > 0) {
      normalized.sort((a, b) => a.startMs - b.startMs);
      out[lectureId] = normalized;
    }
  }
  return out;
}

/** Returns the next monotonic transcript sequence number for a lecture. */
function nextTranscriptSequence(lines: readonly NotebookTranscriptSegment[]): number {
  let max = 0;
  for (const line of lines) {
    // Read the trailing digits by scanning backwards: `/(\d+)$/` makes the
    // analyser assume quadratic backtracking on a long id.
    let end = line.id.length;
    let start = end;
    while (start > 0) {
      const code = line.id.charCodeAt(start - 1);
      if (code < 48 || code > 57) break;
      start -= 1;
    }
    if (start === end) continue;
    const value = Number.parseInt(line.id.slice(start, end), 10);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return max + 1;
}

/**
 * Marker prefix distinguishing verbatim transcript search hits from saved audio
 * bookmarks inside the shared `SearchHit` wire shape.
 */
export const TRANSCRIPT_HIT_ID_PREFIX = 'transcript:';

export function transcriptSearchBlockId(segmentId: string): string {
  return `${TRANSCRIPT_HIT_ID_PREFIX}${segmentId}`;
}

export function isTranscriptSearchBlockId(blockId: string): boolean {
  return blockId.startsWith(TRANSCRIPT_HIT_ID_PREFIX);
}

export function transcriptSegmentIdFromHit(blockId: string): string | null {
  if (!isTranscriptSearchBlockId(blockId)) return null;
  const id = blockId.slice(TRANSCRIPT_HIT_ID_PREFIX.length);
  return id.length > 0 ? id : null;
}

export function createDemoNotebookDataset(now: number = Date.now()): {
  courses: Course[];
  lectures: Lecture[];
  blocksByLecture: Record<string, NoteBlock[]>;
} {
  const mkCourse = (
    id: string,
    title: string,
    colorHex: string,
    glossaryHint: string,
    daysAgo: number,
    hrsAgo: number,
  ): Course => ({
    id,
    title,
    colorHex,
    glossaryHint,
    createdAt: now - 86_400_000 * daysAgo,
    updatedAt: now - 3_600_000 * hrsAgo,
  });

  const mkLec = (
    id: string,
    courseId: string,
    title: string,
    startedAgoMs: number,
    endedAgoMs: number,
    durationMs: number,
    audioPath: string,
  ): Lecture => ({
    id,
    courseId,
    title,
    startedAt: now - startedAgoMs,
    endedAt: now - endedAgoMs,
    durationMs,
    audioPath,
    status: 'COMPLETED',
  });

  const c1 = mkCourse(
    'course_dsa',
    'Data Structures & Algorithms',
    '#2563EB',
    'AVL tree, Red-Black Tree, Big-O, std::vector, đường đi',
    7,
    1,
  );
  const c2 = mkCourse(
    'course_os',
    'Operating Systems',
    '#0F766E',
    'scheduler, mutex, virtual memory, page fault',
    5,
    2,
  );
  const c3 = mkCourse(
    'course_eng',
    'Academic English',
    '#B45309',
    'thesis statement, synthesis, cohesion',
    3,
    3,
  );
  const l1 = mkLec(
    'lec_avl',
    c1.id,
    'Balanced Search Trees & Graph Paths',
    3_600_000,
    480_000,
    3_120_000,
    'lecture_avl.ogg',
  );
  const l2 = mkLec(
    'lec_sched',
    c2.id,
    'Process Scheduling & Locks',
    7_200_000,
    4_200_000,
    2_700_000,
    'lecture_sched.ogg',
  );

  const avlKeys = FractionalIndex.generateEvenKeys(11);
  const schedKeys = FractionalIndex.generateEvenKeys(2);

  const mkBlock = (
    id: string,
    lectureId: string,
    sortKey: string,
    type: BlockType,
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
    mkBlock('blk_1', l1.id, avlKeys[0]!, 'h1', 'Balanced Search Trees & Shortest Paths', 0, 14_000),
    mkBlock(
      'blk_2',
      l1.id,
      avlKeys[1]!,
      'paragraph',
      'Trong bài giảng hôm nay, chúng ta phân tích **AVL Tree** và thuật toán tìm **đường đi ngắn nhất** với `std::vector`. Xem thêm tài liệu [CLRS Reference](https://example.edu/clrs) với độ phức tạp $O(\\log n)$.',
      14_000,
      42_000,
    ),
    mkBlock('blk_3', l1.id, avlKeys[2]!, 'h2', 'Rotation & Height Balance', 42_000, 68_000),
    mkBlock(
      'blk_4',
      l1.id,
      avlKeys[3]!,
      'callout',
      'An AVL node keeps balance factor $\\in \\{-1, 0, 1\\}$ after every insertion.',
      68_000,
      95_000,
      { calloutKind: 'definition' },
    ),
    mkBlock(
      'blk_5',
      l1.id,
      avlKeys[4]!,
      'bullet',
      'Single right rotation fixes LL imbalance\nDouble left-right rotation fixes LR imbalance',
      95_000,
      125_000,
    ),
    mkBlock(
      'blk_6',
      l1.id,
      avlKeys[5]!,
      'numbered',
      'Compute node height difference\nApply single or double rotation\nUpdate parent height',
      125_000,
      155_000,
    ),
    mkBlock(
      'blk_7',
      l1.id,
      avlKeys[6]!,
      'math',
      'T(n) = O(\\log n) \\quad \\text{for search, insert, delete}',
      155_000,
      190_000,
    ),
    mkBlock(
      'blk_8',
      l1.id,
      avlKeys[7]!,
      'code',
      'int height(Node* n) {\n  return n ? n->height : 0;\n}',
      190_000,
      235_000,
      { codeLang: 'cpp' },
    ),
    mkBlock(
      'blk_9',
      l1.id,
      avlKeys[8]!,
      'callout',
      'Expect one tracing question comparing AVL rotations and Red-Black recoloring.',
      235_000,
      270_000,
      { calloutKind: 'exam_tip' },
    ),
    mkBlock('blk_10', l1.id, avlKeys[9]!, 'divider', '', 270_000, 275_000),
    mkBlock(
      'blk_11',
      l1.id,
      avlKeys[10]!,
      'audio_bookmark',
      'Lecturer sketched board example for LR rotation.',
      275_000,
      305_000,
    ),
  ];

  const schedBlocks: NoteBlock[] = [
    mkBlock('blk_os_1', l2.id, schedKeys[0]!, 'h1', 'CPU Scheduling Fundamentals', 0, 15_000),
    mkBlock(
      'blk_os_2',
      l2.id,
      schedKeys[1]!,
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
    blocksByLecture: {
      [l1.id]: avlBlocks,
      [l2.id]: schedBlocks,
    },
  };
}

/**
 * A short, plausible verbatim transcript for the demo workspace so the
 * Full Transcript panel and global transcript search are non-empty on first run.
 */
export function createDemoTranscriptsByLecture(
  _now: number = Date.now(),
): TranscriptSegmentsByLecture {
  const mk = (
    lectureId: string,
    index: number,
    startMs: number,
    text: string,
  ): NotebookTranscriptSegment => ({
    id: `trn_${lectureId}_${index}`,
    startMs,
    endMs: startMs + 6_000,
    speaker: null,
    text,
    source: 'live_audio',
  });

  return {
    lec_avl: [
      mk('lec_avl', 1, 0, 'Hôm nay chúng ta sẽ tìm hiểu về cây tìm kiếm cân bằng AVL.'),
      mk('lec_avl', 2, 14_000, 'Mỗi nút lưu chiều cao và hệ số cân bằng trong khoảng trừ một đến một.'),
      mk('lec_avl', 3, 42_000, 'Khi cây lệch về bên trái thì ta xoay phải đơn để cân bằng lại.'),
      mk('lec_avl', 4, 95_000, 'Với trường hợp lệch trái phải ta cần xoay kép trái rồi phải.'),
      mk('lec_avl', 5, 190_000, 'Chiều cao của cây AVL luôn là O log n nên tìm kiếm rất nhanh.'),
    ],
    lec_sched: [
      mk('lec_sched', 1, 0, 'Chúng ta bắt đầu với bộ lập lịch vòng tròn round robin.'),
      mk('lec_sched', 2, 15_000, 'Mỗi tiến trình được chạy một lượng tử thời gian cố định.'),
      mk('lec_sched', 3, 30_000, 'Khi hết lượng tử thì tiến trình quay lại cuối hàng đợi.'),
    ],
  };
}

export class InMemoryNotebookPersistence implements NotebookPersistenceAdapter {
  private snapshot: NotebookPersistedSnapshot | null = null;
  private secrets: NotebookStoredSecrets | null = null;

  load(defaults: NotebookPersistenceDefaults): NotebookPersistenceLoadResult {
    if (!this.snapshot) {
      this.snapshot = {
        schemaVersion: NOTEBOOK_SCHEMA_VERSION,
        courses: [],
        lectures: [],
        blocksByLecture: {},
        qaByLecture: {},
        transcriptsByLecture: {},
        activeCourseId: null,
        activeLectureId: null,
        theme: defaults.theme,
        endpoint: { ...defaults.endpoint },
        preferences: { ...defaults.preferences },
        vaultStatus: 'ok',
        revision: 1,
      };
    }
    if (!this.secrets) {
      this.secrets = { ...defaults.secrets };
    }
    return {
      snapshot: this.snapshot,
      secrets: this.secrets,
    };
  }

  saveSnapshot(snapshot: NotebookPersistedSnapshot): void {
    this.snapshot = snapshot;
  }

  saveSecrets(secrets: NotebookStoredSecrets): void {
    this.secrets = { ...secrets };
  }
}

function clampRefinementProgress(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  if (progress > 1) return Math.min(1, Math.max(0, progress / 100));
  return Math.min(1, Math.max(0, progress));
}

function defaultEndpointConfig(overrides?: Partial<EndpointConfig>): EndpointConfig {
  return {
    baseUrl: overrides?.baseUrl ?? '',
    liveModel: overrides?.liveModel ?? DEFAULT_LIVE_MODEL,
    consolidatorModel: overrides?.consolidatorModel ?? DEFAULT_CONSOLIDATOR_MODEL,
    cfAccessClientId: overrides?.cfAccessClientId ?? '',
  };
}

export class NotebookStore {
  private readonly persistence: NotebookPersistenceAdapter;
  private readonly clock: () => number;
  private state: NotebookPersistedSnapshot;
  private secrets: NotebookStoredSecrets;
  private refinement: RefinementStatus = {
    lectureId: null,
    phase: 'idle',
    label: '',
    progress: 0,
  };
  private searchQuery = '';
  private searchHits: SearchHit[] = [];
  private readonly transcriptListeners = new Set<() => void>();

  constructor(options: NotebookStoreOptions = {}) {
    this.persistence = options.persistence ?? new InMemoryNotebookPersistence();
    this.clock = options.clock ?? (() => Date.now());

    const defaults: NotebookPersistenceDefaults = {
      endpoint: defaultEndpointConfig(options.defaultEndpoint),
      theme: options.defaultTheme ?? 'light',
      preferences: normalizeStudioPreferences(options.defaultPreferences, DEFAULT_STUDIO_PREFERENCES),
      secrets: {
        apiKey: options.defaultSecrets?.apiKey ?? '',
        cfAccessClientSecret: options.defaultSecrets?.cfAccessClientSecret ?? '',
      },
    };

    const loaded = this.persistence.load(defaults);
    this.state = {
      ...loaded.snapshot,
      endpoint: { ...loaded.snapshot.endpoint },
      preferences: normalizeStudioPreferences(loaded.snapshot.preferences, defaults.preferences),
      vaultStatus: loaded.snapshot.vaultStatus === 'corrupted' ? 'corrupted' : 'ok',
      transcriptsByLecture: normalizeTranscriptsByLecture(
        loaded.snapshot.transcriptsByLecture,
      ),
    };
    for (const [lectureId, blocks] of Object.entries(this.state.blocksByLecture)) {
      persistPrivateNoteLineage(lectureId, blocks);
    }
    this.secrets = {
      apiKey: loaded.secrets.apiKey,
      cfAccessClientSecret: loaded.secrets.cfAccessClientSecret,
    };

    if (loaded.needsSaveSecrets) {
      this.persistSecrets();
    }
    if (loaded.needsSaveSnapshot) {
      this.persistSnapshot();
    }
    if (options.seedDemo && this.state.courses.length === 0) {
      this.seedDemoWorkspace();
    }
  }

  private persistSnapshot(): void {
    this.persistence.saveSnapshot({
      schemaVersion: NOTEBOOK_SCHEMA_VERSION,
      courses: this.state.courses,
      lectures: this.state.lectures,
      blocksByLecture: this.state.blocksByLecture,
      qaByLecture: this.state.qaByLecture,
      transcriptsByLecture: this.state.transcriptsByLecture,
      activeCourseId: this.state.activeCourseId,
      activeLectureId: this.state.activeLectureId,
      theme: this.state.theme,
      endpoint: { ...this.state.endpoint },
      preferences: { ...this.state.preferences },
      vaultStatus: this.state.vaultStatus,
      revision: this.state.revision,
    });
  }

  private persistSecrets(): void {
    this.persistence.saveSecrets({
      apiKey: this.secrets.apiKey,
      cfAccessClientSecret: this.secrets.cfAccessClientSecret,
    });
  }

  // ─── Read Accessors & Projections ──────────────────────────────────────────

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

  getRevision(): number {
    return this.state.revision;
  }

  bumpRevision(): number {
    this.state.revision += 1;
    this.persistSnapshot();
    return this.state.revision;
  }

  getBlocks(lectureId: string | null): NoteBlock[] {
    if (!lectureId) return [];
    return this.state.blocksByLecture[lectureId] ?? [];
  }

  getActiveBlocks(lectureId: string | null): NoteBlock[] {
    return this.getBlocks(lectureId).filter((b) => b.status !== 'retracted');
  }

  getQaTurns(lectureId: string | null): QaTurn[] {
    if (!lectureId) return [];
    return this.state.qaByLecture[lectureId] ?? [];
  }

  /** Verbatim transcript lines for a lecture, ordered by audio offset. */
  getTranscriptSegments(lectureId: string | null): readonly NotebookTranscriptSegment[] {
    if (!lectureId) return EMPTY_TRANSCRIPT_SEGMENTS;
    return this.state.transcriptsByLecture[lectureId] ?? EMPTY_TRANSCRIPT_SEGMENTS;
  }

  /**
   * Subscribes to verbatim transcript changes (new speech, rebuilds, deletes).
   * Used by `HostRuntime` so the transcript panel can re-render live.
   */
  observeTranscripts(listener: () => void): () => void {
    this.transcriptListeners.add(listener);
    return () => {
      this.transcriptListeners.delete(listener);
    };
  }

  private notifyTranscriptsChanged(): void {
    for (const listener of this.transcriptListeners) listener();
  }

  /**
   * Appends one verbatim transcript line and persists it immediately so a page
   * reload never loses speech that was already heard.
   *
   * A live caption is re-sent every few hundred milliseconds as the sentence
   * grows; `lineId` identifies that caption, so a re-send rewrites the stored
   * line in place instead of filling the transcript (and its 4 000-line cap)
   * with near-copies and pushing out the start of the session.
   *
   * Returns the stored line, or null when the input was empty, a duplicate of the
   * previous line, or the lecture is unknown.
   */
  appendTranscriptSegment(
    lectureId: string,
    input: {
      startMs: number;
      endMs?: number | null;
      speaker?: string | null;
      text: string;
      source?: NotebookTranscriptSegment['source'];
      lineId?: string | null;
    },
  ): NotebookTranscriptSegment | null {
    if (!this.state.lectures.some((l) => l.id === lectureId)) return null;
    const text = typeof input.text === 'string' ? input.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) return null;

    const lines = [...(this.state.transcriptsByLecture[lectureId] ?? [])];
    const startMs = clampTranscriptMs(input.startMs);
    const endMs = Math.max(startMs, clampTranscriptMs(input.endMs ?? startMs));
    const source: NotebookTranscriptSegment['source'] =
      input.source === 'meet_caption' ? 'meet_caption' : 'live_audio';
    const speaker =
      typeof input.speaker === 'string' && input.speaker.trim().length > 0
        ? input.speaker.replace(/\s+/g, ' ').trim().slice(0, 80)
        : null;
    const lineId =
      typeof input.lineId === 'string' && input.lineId.trim().length > 0
        ? input.lineId.trim().slice(0, 80)
        : null;

    // Same caption, later version of the sentence: keep the earlier moment (that
    // is when the speaker started) and write the longer text in place.
    if (lineId) {
      const existingIndex = lines.findIndex((line) => line.lineId === lineId);
      if (existingIndex >= 0) {
        const existing = lines[existingIndex]!;
        const nextText = text.slice(0, MAX_TRANSCRIPT_SEGMENT_CHARS);
        if (existing.text === nextText && existing.speaker === speaker) return null;
        const updated: NotebookTranscriptSegment = {
          ...existing,
          speaker,
          text: nextText,
          endMs: Math.max(existing.startMs, endMs),
          ...(lineId ? { lineId } : {}),
        };
        lines[existingIndex] = updated;
        this.state.transcriptsByLecture[lectureId] = lines;
        this.persistSnapshot();
        this.notifyTranscriptsChanged();
        return updated;
      }
    }

    const previous = lines[lines.length - 1];
    if (previous) {
      const sameText =
        foldVietnameseText(previous.text) === foldVietnameseText(text) &&
        Math.abs(previous.startMs - startMs) <= MAX_TRANSCRIPT_DUPLICATE_WINDOW_MS;
      if (sameText) return null;
    }

    const segment: NotebookTranscriptSegment = {
      id: `trn_${lectureId}_${nextTranscriptSequence(lines)}`,
      startMs,
      endMs,
      speaker,
      text: text.slice(0, MAX_TRANSCRIPT_SEGMENT_CHARS),
      source,
      ...(lineId ? { lineId } : {}),
    };
    lines.push(segment);
    if (lines.length > MAX_TRANSCRIPT_SEGMENTS_PER_LECTURE) {
      lines.splice(0, lines.length - MAX_TRANSCRIPT_SEGMENTS_PER_LECTURE);
    }
    this.state.transcriptsByLecture[lectureId] = lines;
    this.persistSnapshot();
    this.notifyTranscriptsChanged();
    return segment;
  }

  clearTranscriptSegments(lectureId: string): void {
    if (!this.state.transcriptsByLecture[lectureId]) return;
    delete this.state.transcriptsByLecture[lectureId];
    this.persistSnapshot();
    this.notifyTranscriptsChanged();
  }

  getRefinement(): RefinementStatus {
    return { ...this.refinement };
  }

  getTheme(): AppTheme {
    return this.state.theme;
  }

  getPreferences(): StudioPreferences {
    return { ...this.state.preferences };
  }

  getEndpointConfig(): EndpointConfig {
    return { ...this.state.endpoint };
  }

  getVaultStatus(): VaultStatus {
    return this.state.vaultStatus;
  }

  hasApiKey(): boolean {
    return this.state.vaultStatus !== 'corrupted' && this.secrets.apiKey.trim().length > 0;
  }

  hasCfAccess(): boolean {
    return (
      this.state.vaultStatus !== 'corrupted' &&
      this.secrets.cfAccessClientSecret.trim().length > 0
    );
  }

  /**
   * Host-internal settings snapshot including write-only secrets for local AI calls.
   * NEVER pass this directly across a HostLink frame or into UI state!
   */
  getInternalSettings(): AppSettings {
    const ok = this.state.vaultStatus !== 'corrupted';
    return {
      baseUrl: this.state.endpoint.baseUrl,
      apiKey: ok ? this.secrets.apiKey : '',
      liveModel: this.state.endpoint.liveModel,
      consolidatorModel: this.state.endpoint.consolidatorModel,
      cfAccessClientId: this.state.endpoint.cfAccessClientId,
      cfAccessClientSecret: ok ? this.secrets.cfAccessClientSecret : '',
      theme: this.state.theme,
      hasApiKey: this.hasApiKey(),
      hasCfAccess: this.hasCfAccess(),
      vaultStatus: this.state.vaultStatus,
      preferences: { ...this.state.preferences },
    };
  }

  /** Structural alias for PcNotebookStore / pcTutorChat compatibility. */
  getSettings(): AppSettings {
    return this.getInternalSettings();
  }

  /** Strictly redacted VaultProjection — guaranteed zero raw secrets. */
  getVaultProjection(capabilities: HostCapabilities): VaultProjection {
    return {
      theme: this.state.theme,
      endpoint: { ...this.state.endpoint },
      hasApiKey: this.hasApiKey(),
      hasCfAccess: this.hasCfAccess(),
      vaultStatus: this.state.vaultStatus,
      preferences: { ...this.state.preferences },
      capabilities: { ...capabilities },
    };
  }

  getDocumentProjection(): DocumentProjection {
    const activeLectureId = this.state.activeLectureId;
    return {
      courses: [...this.state.courses],
      activeCourseId: this.state.activeCourseId,
      lectures: [...this.state.lectures],
      activeLectureId,
      blocks: this.getActiveBlocks(activeLectureId),
      revision: this.state.revision,
      qaTurns: [...this.getQaTurns(activeLectureId)],
      refinement: { ...this.refinement },
      searchQuery: this.searchQuery,
      searchHits: [...this.searchHits],
    };
  }

  // ─── Course & Lecture Lifecycle ────────────────────────────────────────────

  selectCourse(courseId: string): boolean {
    if (!this.state.courses.some((c) => c.id === courseId)) return false;
    this.state.activeCourseId = courseId;
    const courseLectures = this.state.lectures.filter((l) => l.courseId === courseId);
    this.state.activeLectureId = courseLectures[0]?.id ?? null;
    this.persistSnapshot();
    return true;
  }

  selectLecture(lectureId: string): boolean {
    const target = this.state.lectures.find((l) => l.id === lectureId);
    if (!target) return false;
    this.state.activeCourseId = target.courseId;
    this.state.activeLectureId = target.id;
    this.persistSnapshot();
    return true;
  }

  saveCourse(input: {
    id?: string | null;
    title: string;
    colorHex: string;
    glossaryHint?: string;
  }): Course {
    const now = this.clock();
    const existingIdx = input.id
      ? this.state.courses.findIndex((c) => c.id === input.id)
      : -1;
    let saved: Course;
    if (existingIdx >= 0) {
      const prev = this.state.courses[existingIdx]!;
      saved = {
        ...prev,
        title: input.title.trim(),
        colorHex: input.colorHex.trim() || prev.colorHex,
        glossaryHint: input.glossaryHint ?? prev.glossaryHint,
        updatedAt: now,
      };
      this.state.courses = this.state.courses.map((c, idx) => (idx === existingIdx ? saved : c));
    } else {
      saved = {
        id: `course_${now}_${Math.floor(Math.random() * 1000)}`,
        title: input.title.trim(),
        colorHex: input.colorHex.trim() || '#2563EB',
        glossaryHint: input.glossaryHint ?? '',
        createdAt: now,
        updatedAt: now,
      };
      this.state.courses = [saved, ...this.state.courses];
      this.state.activeCourseId = saved.id;
      this.state.activeLectureId = null;
    }
    this.state.revision += 1;
    this.persistSnapshot();
    return saved;
  }

  deleteCourse(courseId: string): string[] {
    const removedLectureIds = this.state.lectures
      .filter((l) => l.courseId === courseId)
      .map((l) => l.id);
    for (const id of removedLectureIds) {
      delete this.state.blocksByLecture[id];
      delete this.state.qaByLecture[id];
      delete this.state.transcriptsByLecture[id];
      if (this.refinement.lectureId === id) {
        this.refinement = { lectureId: null, phase: 'idle', label: '', progress: 0 };
      }
    }
    this.state.lectures = this.state.lectures.filter((l) => l.courseId !== courseId);
    this.state.courses = this.state.courses.filter((c) => c.id !== courseId);
    if (this.state.activeCourseId === courseId) {
      this.state.activeCourseId = this.state.courses[0]?.id ?? null;
      const nextLec = this.state.lectures.find((l) => l.courseId === this.state.activeCourseId);
      this.state.activeLectureId = nextLec?.id ?? null;
    }
    this.state.revision += 1;
    this.persistSnapshot();
    if (removedLectureIds.length > 0) this.notifyTranscriptsChanged();
    return removedLectureIds;
  }

  createLecture(
    courseId: string,
    title?: string | null,
    options?: { defaultTitlePrefix?: string; audioPathPrefix?: string },
  ): Lecture {
    const now = this.clock();
    const count = this.state.lectures.filter((l) => l.courseId === courseId).length;
    const prefix = options?.defaultTitlePrefix ?? 'Session';
    const audioPrefix = options?.audioPathPrefix ?? 'pc_audio_';
    const lecture: Lecture = {
      id: `lec_${now}_${Math.floor(Math.random() * 1000)}`,
      courseId,
      title: title?.trim() || `${prefix} ${count + 1}`,
      startedAt: now,
      endedAt: null,
      durationMs: 0,
      audioPath: `${audioPrefix}${now}`,
      status: 'RECORDING',
    };
    this.state.lectures = [lecture, ...this.state.lectures];
    this.state.activeCourseId = courseId;
    this.state.activeLectureId = lecture.id;
    this.state.blocksByLecture[lecture.id] = [];
    this.state.revision += 1;
    this.persistSnapshot();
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
      this.persistSnapshot();
    }
    return updated;
  }

  deleteLecture(lectureId: string): boolean {
    const existed = this.state.lectures.some((l) => l.id === lectureId);
    if (!existed) return false;
    this.state.lectures = this.state.lectures.filter((l) => l.id !== lectureId);
    delete this.state.blocksByLecture[lectureId];
    delete this.state.qaByLecture[lectureId];
    delete this.state.transcriptsByLecture[lectureId];
    if (this.refinement.lectureId === lectureId) {
      this.refinement = { lectureId: null, phase: 'idle', label: '', progress: 0 };
    }
    if (this.state.activeLectureId === lectureId) {
      const fallback = this.state.lectures.find((l) => l.courseId === this.state.activeCourseId);
      this.state.activeLectureId = fallback?.id ?? null;
    }
    this.state.revision += 1;
    this.persistSnapshot();
    this.notifyTranscriptsChanged();
    return true;
  }

  // ─── Block Mutations, Base-62 FractionalIndex & user_locked Preservation ───

  setBlocks(lectureId: string, blocks: NoteBlock[]): void {
    persistPrivateNoteLineage(lectureId, blocks);
    this.state.blocksByLecture[lectureId] = [...blocks];
    this.state.revision += 1;
    this.persistSnapshot();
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
    const nextRevision = this.state.revision + 1;
    const updated: NoteBlock = {
      ...prev,
      type: input.type ?? prev.type,
      contentMd: input.contentMd,
      codeLang: input.codeLang !== undefined ? input.codeLang : prev.codeLang,
      status: 'user_locked',
      revision: nextRevision,
      updatedAt: this.clock(),
    };
    blocks[idx] = updated;
    this.state.blocksByLecture[input.lectureId] = blocks;
    this.state.revision = nextRevision;
    this.persistSnapshot();
    return [{ type: 'update', block: updated }];
  }

  applyUserCreateBlock(input: {
    lectureId: string;
    afterBlockId?: string | null;
    type: BlockType;
    contentMd: string;
    codeLang?: string | null;
    calloutKind?: CalloutKind | null;
    audioStartMs?: number;
    audioEndMs?: number;
  }, { prepend = false }: { prepend?: boolean } = {}): BlockDelta[] {
    const blocks = [...this.getBlocks(input.lectureId)];
    const now = this.clock();
    const afterIdx = input.afterBlockId ? blocks.findIndex((b) => b.id === input.afterBlockId) : -1;
    const sortKey = prepend
      ? betweenSortKey(null, blocks.find((block) => block.sortKey)?.sortKey ?? null)
      : afterIdx >= 0
        ? betweenSortKey(blocks[afterIdx]!.sortKey, blocks[afterIdx + 1]?.sortKey ?? null)
        : nextFractionalSortKey(blocks[blocks.length - 1]?.sortKey ?? null);
    const nextRevision = this.state.revision + 1;
    const created: NoteBlock = {
      id: `user_${now}_${Math.random().toString(36).slice(2, 6)}`,
      lectureId: input.lectureId,
      sortKey,
      type: input.type,
      contentMd: input.contentMd,
      codeLang: input.codeLang ?? null,
      calloutKind: input.calloutKind ?? null,
      audioStartMs: input.audioStartMs ?? 0,
      audioEndMs: input.audioEndMs ?? 0,
      status: 'user_locked',
      supersededBy: null,
      revision: nextRevision,
      updatedAt: now,
    };
    if (prepend) {
      const position = blocks.findIndex((block) => block.sortKey.length > 0 && sortKey < block.sortKey);
      blocks.splice(position >= 0 ? position : blocks.length, 0, created);
    } else if (afterIdx >= 0) blocks.splice(afterIdx + 1, 0, created);
    else blocks.push(created);
    this.state.blocksByLecture[input.lectureId] = blocks;
    this.state.revision = nextRevision;
    this.persistSnapshot();
    return [
      {
        type: 'insert',
        block: created,
        afterBlockId: !prepend && afterIdx >= 0 ? blocks[afterIdx]!.id : null,
      },
    ];
  }

  applyUserDeleteBlock(lectureId: string, blockId: string): BlockDelta[] {
    const blocks = this.getBlocks(lectureId);
    if (!blocks.some((b) => b.id === blockId)) return [];
    this.state.blocksByLecture[lectureId] = blocks.filter((b) => b.id !== blockId);
    this.state.revision += 1;
    this.persistSnapshot();
    return [{ type: 'retract', blockId }];
  }

  insertAudioBookmark(lectureId: string, startMs: number, endMs: number): BlockDelta[] {
    const blocks = [...this.getBlocks(lectureId)];
    const now = this.clock();
    const nextRevision = this.state.revision + 1;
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
      revision: nextRevision,
      updatedAt: now,
    };
    const prevActive = [...blocks].reverse().find((b) => b.status !== 'retracted');
    blocks.push(bookmark);
    this.state.blocksByLecture[lectureId] = blocks;
    this.state.revision = nextRevision;
    this.persistSnapshot();
    return [{ type: 'insert', block: bookmark, afterBlockId: prevActive?.id ?? null }];
  }

  /**
   * Apply incoming block deltas while strictly preserving `user_locked` blocks.
   */
  applyBlockDeltas(lectureId: string, deltas: readonly BlockDelta[]): BlockDelta[] {
    if (deltas.length === 0) return [];
    const current = [...this.getBlocks(lectureId)];
    const lockedIds = new Set(current.filter((b) => b.status === 'user_locked').map((b) => b.id));
    const applied: BlockDelta[] = [];

    for (const delta of deltas) {
      switch (delta.type) {
        case 'insert': {
          if (lockedIds.has(delta.block.id) || current.some((b) => b.id === delta.block.id)) {
            break;
          }
          const idx = delta.afterBlockId
            ? current.findIndex((b) => b.id === delta.afterBlockId)
            : -1;
          const sortKey =
            delta.block.sortKey && delta.block.sortKey.length > 0
              ? delta.block.sortKey
              : idx >= 0
                ? betweenSortKey(current[idx]!.sortKey, current[idx + 1]?.sortKey ?? null)
                : nextFractionalSortKey(current[current.length - 1]?.sortKey ?? null);
          const inserted: NoteBlock = { ...delta.block, sortKey };
          if (idx >= 0) {
            current.splice(idx + 1, 0, inserted);
          } else if (current.length > 0 && inserted.sortKey.length > 0) {
            const sortPos = current.findIndex(
              (b) => b.sortKey.length > 0 && inserted.sortKey < b.sortKey,
            );
            if (sortPos >= 0) {
              current.splice(sortPos, 0, inserted);
            } else {
              current.push(inserted);
            }
          } else {
            current.push(inserted);
          }
          if (inserted.status === 'user_locked') lockedIds.add(inserted.id);
          applied.push({ ...delta, block: inserted });
          break;
        }
        case 'update': {
          if (lockedIds.has(delta.block.id) && delta.block.status !== 'user_locked') {
            break;
          }
          const idx = current.findIndex((b) => b.id === delta.block.id);
          if (idx >= 0) current[idx] = delta.block;
          else current.push(delta.block);
          if (delta.block.status === 'user_locked') lockedIds.add(delta.block.id);
          applied.push(delta);
          break;
        }
        case 'retract': {
          if (lockedIds.has(delta.blockId)) break;
          const idx = current.findIndex((b) => b.id === delta.blockId);
          if (idx >= 0) {
            current.splice(idx, 1);
            applied.push(delta);
          }
          break;
        }
        case 'replace': {
          if (lockedIds.has(delta.retractedBlockId) || lockedIds.has(delta.replacement.id)) {
            break;
          }
          const idx = current.findIndex((b) => b.id === delta.retractedBlockId);
          if (idx >= 0) current.splice(idx, 1, delta.replacement);
          else current.push(delta.replacement);
          if (delta.replacement.status === 'user_locked') lockedIds.add(delta.replacement.id);
          applied.push(delta);
          break;
        }
      }
    }

    if (applied.length > 0) {
      persistPrivateNoteDeltas(lectureId, applied);
      this.state.blocksByLecture[lectureId] = current.filter((b) => b.status !== 'retracted');
      this.state.revision += 1;
      this.persistSnapshot();
    }
    return applied;
  }

  // ─── Search, Export, Q&A & Refinement ──────────────────────────────────────

  search(query: string): SearchHit[] {
    this.searchQuery = query;
    const q = foldVietnameseText(query.trim());
    if (!q) {
      this.searchHits = [];
      return [];
    }
    const hits: SearchHit[] = [];

    for (const lec of this.state.lectures) {
      const course = this.state.courses.find((c) => c.id === lec.courseId);
      const blocks = this.getActiveBlocks(lec.id);
      const titleMatched =
        foldVietnameseText(lec.title).includes(q) ||
        (course ? foldVietnameseText(course.title).includes(q) : false);

      let matchedBlockInLecture = false;
      for (const block of blocks) {
        if (foldVietnameseText(decodeMarkdownText(block.contentMd)).includes(q)) {
          matchedBlockInLecture = true;
          hits.push({
            blockId: block.id,
            lectureId: lec.id,
            lectureTitle: lec.title,
            courseId: lec.courseId,
            courseTitle: course?.title ?? 'Course',
            blockType: block.type,
            snippet: buildSearchSnippet(block.contentMd),
            audioStartMs: block.audioStartMs,
            rank: hits.length + 1,
          });
        }
      }

      // Verbatim transcript lines are searchable with the same diacritic-insensitive
      // folding, so "dien tu" finds "điện từ" exactly as typed speech was heard.
      for (const line of this.getTranscriptSegments(lec.id)) {
        if (!foldVietnameseText(line.text).includes(q)) continue;
        hits.push({
          blockId: transcriptSearchBlockId(line.id),
          lectureId: lec.id,
          lectureTitle: lec.title,
          courseId: lec.courseId,
          courseTitle: course?.title ?? 'Course',
          blockType: 'audio_bookmark',
          snippet: line.speaker ? `${line.speaker}: ${line.text}` : line.text,
          audioStartMs: line.startMs,
          rank: hits.length + 1,
        });
      }

      if (titleMatched && !matchedBlockInLecture) {
        hits.push({
          blockId: blocks[0]?.id ?? lec.id,
          lectureId: lec.id,
          lectureTitle: lec.title,
          courseId: lec.courseId,
          courseTitle: course?.title ?? 'Course',
          blockType: blocks[0]?.type ?? 'h1',
          snippet: buildSearchSnippet(blocks[0]?.contentMd ?? escapeMarkdownText(lec.title)),
          audioStartMs: blocks[0]?.audioStartMs ?? 0,
          rank: hits.length + 1,
        });
      }
    }

    const bounded = hits.slice(0, 40);
    this.searchHits = bounded;
    return bounded;
  }

  exportMarkdown(lectureId: string): string | null {
    const lecture = this.state.lectures.find((l) => l.id === lectureId);
    if (!lecture) return null;
    return formatLectureMarkdown(lecture, filterPrivateNotesForExport(lectureId, this.getBlocks(lectureId)));
  }

  setQaTurns(lectureId: string, turns: QaTurn[]): void {
    this.state.qaByLecture[lectureId] = [...turns];
    this.persistSnapshot();
  }

  clearQaTurns(lectureId: string): void {
    delete this.state.qaByLecture[lectureId];
    this.persistSnapshot();
  }

  setRefinement(status: RefinementStatus): RefinementStatus {
    this.refinement = {
      lectureId: status.lectureId,
      phase: status.phase,
      label: status.label,
      progress: clampRefinementProgress(status.progress),
    };
    return { ...this.refinement };
  }

  // ─── Vault, Theme, Preferences & Partial-Secret Merge ──────────────────────

  setTheme(theme: AppTheme): void {
    this.state.theme = theme;
    this.persistSnapshot();
  }

  updatePreferences(patch: StudioPreferencesPatch): StudioPreferences {
    this.state.preferences = normalizeStudioPreferences(patch, this.state.preferences);
    this.persistSnapshot();
    return this.getPreferences();
  }

  updateEndpoint(config: EndpointConfigPatch, writeOnlySecrets?: WriteOnlySecrets): void {
    this.state.endpoint = {
      baseUrl: config.baseUrl !== undefined ? config.baseUrl : this.state.endpoint.baseUrl,
      liveModel: config.liveModel !== undefined ? config.liveModel : this.state.endpoint.liveModel,
      consolidatorModel:
        config.consolidatorModel !== undefined
          ? config.consolidatorModel
          : this.state.endpoint.consolidatorModel,
      cfAccessClientId:
        config.cfAccessClientId !== undefined
          ? config.cfAccessClientId
          : this.state.endpoint.cfAccessClientId,
    };

    let secretsChanged = false;
    if (writeOnlySecrets) {
      if (writeOnlySecrets.apiKey === null) {
        this.secrets.apiKey = '';
        secretsChanged = true;
      } else if (typeof writeOnlySecrets.apiKey === 'string') {
        this.secrets.apiKey = writeOnlySecrets.apiKey;
        secretsChanged = true;
      }

      if (writeOnlySecrets.cfAccessClientSecret === null) {
        this.secrets.cfAccessClientSecret = '';
        secretsChanged = true;
      } else if (typeof writeOnlySecrets.cfAccessClientSecret === 'string') {
        this.secrets.cfAccessClientSecret = writeOnlySecrets.cfAccessClientSecret;
        secretsChanged = true;
      }

      if (secretsChanged && this.state.vaultStatus === 'corrupted') {
        this.state.vaultStatus = 'ok';
      }
    }

    if (secretsChanged) {
      this.persistSecrets();
    }
    this.persistSnapshot();
  }

  resolveSettingsForTest(overrides?: {
    config?: EndpointConfigPatch;
    writeOnlySecrets?: WriteOnlySecrets;
  }): AppSettings {
    const base = this.getInternalSettings();
    if (!overrides) return base;
    const cfg = overrides.config ?? {};
    const sec = overrides.writeOnlySecrets;
    const apiKey =
      sec?.apiKey === null
        ? ''
        : typeof sec?.apiKey === 'string'
          ? sec.apiKey
          : base.apiKey;
    const cfAccessClientSecret =
      sec?.cfAccessClientSecret === null
        ? ''
        : typeof sec?.cfAccessClientSecret === 'string'
          ? sec.cfAccessClientSecret
          : base.cfAccessClientSecret;
    return {
      ...base,
      baseUrl: cfg.baseUrl !== undefined ? cfg.baseUrl : base.baseUrl,
      liveModel: cfg.liveModel !== undefined ? cfg.liveModel : base.liveModel,
      consolidatorModel:
        cfg.consolidatorModel !== undefined ? cfg.consolidatorModel : base.consolidatorModel,
      cfAccessClientId:
        cfg.cfAccessClientId !== undefined ? cfg.cfAccessClientId : base.cfAccessClientId,
      apiKey,
      cfAccessClientSecret,
      hasApiKey: apiKey.trim().length > 0,
      hasCfAccess: cfAccessClientSecret.trim().length > 0,
    };
  }

  resetVault(): void {
    this.secrets = { apiKey: '', cfAccessClientSecret: '' };
    this.state.vaultStatus = 'ok';
    this.persistSecrets();
    this.persistSnapshot();
  }

  setVaultStatus(status: VaultStatus): void {
    this.state.vaultStatus = status;
    this.persistSnapshot();
  }

  /**
   * Backwards-compatible legacy settings save supporting partial-secret merge flags.
   */
  saveSettings(settings: AppSettings): void {
    this.state.theme = settings.theme;
    const writeOnlySecrets: WriteOnlySecrets = {};
    if (settings.apiKey.trim().length > 0) {
      writeOnlySecrets.apiKey = settings.apiKey;
    } else if (settings.clearApiKey === true) {
      writeOnlySecrets.apiKey = null;
    }
    if (settings.cfAccessClientSecret.trim().length > 0) {
      writeOnlySecrets.cfAccessClientSecret = settings.cfAccessClientSecret;
    } else if (settings.clearCfAccessSecret === true) {
      writeOnlySecrets.cfAccessClientSecret = null;
    }
    if (settings.preferences) {
      this.state.preferences = normalizeStudioPreferences(
        settings.preferences,
        this.state.preferences,
      );
    }
    this.updateEndpoint(
      {
        baseUrl: settings.baseUrl,
        liveModel: settings.liveModel,
        consolidatorModel: settings.consolidatorModel,
        cfAccessClientId: settings.cfAccessClientId,
      },
      Object.keys(writeOnlySecrets).length > 0 ? writeOnlySecrets : undefined,
    );
  }

  // ─── Dataset & Test/Hydration Helpers ──────────────────────────────────────

  seedDemoWorkspace(): void {
    const demo = createDemoNotebookDataset(this.clock());
    this.state.courses = demo.courses;
    this.state.lectures = demo.lectures;
    this.state.blocksByLecture = demo.blocksByLecture;
    this.state.qaByLecture = {};
    this.state.transcriptsByLecture = createDemoTranscriptsByLecture(this.clock());
    this.state.activeCourseId = demo.courses[0]?.id ?? null;
    this.state.activeLectureId = demo.lectures[0]?.id ?? null;
    this.state.revision = Math.max(1, this.state.revision);
    this.refinement = { lectureId: null, phase: 'idle', label: '', progress: 0 };
    this.searchQuery = '';
    this.searchHits = [];
    this.persistSnapshot();
    this.notifyTranscriptsChanged();
  }

  resetEmptyState(): void {
    this.state.courses = [];
    this.state.lectures = [];
    this.state.blocksByLecture = {};
    this.state.qaByLecture = {};
    this.state.transcriptsByLecture = {};
    this.state.activeCourseId = null;
    this.state.activeLectureId = null;
    this.state.revision = 0;
    this.refinement = { lectureId: null, phase: 'idle', label: '', progress: 0 };
    this.searchQuery = '';
    this.searchHits = [];
    this.persistSnapshot();
    this.notifyTranscriptsChanged();
  }

  replaceDocumentState(input: {
    courses: Course[];
    activeCourseId: string | null;
    lectures: Lecture[];
    activeLectureId: string | null;
    blocks: NoteBlock[];
    revision: number;
    qaTurns?: QaTurn[];
    refinement?: RefinementStatus;
  }): void {
    this.state.courses = [...input.courses];
    this.state.activeCourseId = input.activeCourseId;
    this.state.lectures = [...input.lectures];
    this.state.activeLectureId = input.activeLectureId;
    if (input.activeLectureId) {
      this.state.blocksByLecture[input.activeLectureId] = [...input.blocks];
      if (input.qaTurns !== undefined) {
        this.state.qaByLecture[input.activeLectureId] = [...input.qaTurns];
      }
    }
    if (input.refinement) {
      this.setRefinement(input.refinement);
    }
    this.state.revision = input.revision;
    this.persistSnapshot();
  }
}
