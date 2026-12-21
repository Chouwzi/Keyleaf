import {
  FRACTIONAL_INDEX_ALPHABET,
  FRACTIONAL_INDEX_MID_CHAR,
  FRACTIONAL_INDEX_SOFT_MAX_LENGTH,
  FractionalIndex,
} from '../shared/fractionalIndex';
import { decodeMarkdownText, escapeMarkdownText } from '../shared/markdownText';
import { formatLectureMarkdown } from '../shared/noteFormatting';
import { getScreenCaptureSearchText, isScreenCaptureBlock } from '../shared/screenCapturePayload';
import { hasTaskLine } from '../shared/taskMarkdown';
import {
  applyRemotePrivateNoteSettings,
  filterPrivateNotesForExport,
  persistPrivateNoteDeltas,
  persistPrivateNoteLineage,
  readPrivateNoteArrays,
} from '../shared/notePrivacy';
import {
  applyRemoteStarredLecture,
  readStarredLectureIds,
} from '../shared/starredLectures';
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
  type WriteOnlySecrets,
} from './hostLink';
import {
  DEFAULT_CONSOLIDATOR_MODEL,
  DEFAULT_LIVE_MODEL,
  type AppSettings,
} from './types';
import type { CloudSyncOpInput, CloudSyncOpRecord } from './pwa/cloudSyncClient';

export const NOTEBOOK_SCHEMA_VERSION = 2;

const VALID_STYLES: ReadonlySet<string> = new Set(['auto', 'study', 'meeting', 'concise', 'custom']);
const VALID_DEPTHS: ReadonlySet<string> = new Set(['thorough', 'standard', 'off']);
const VALID_PACES: ReadonlySet<string> = new Set(['balanced', 'fast']);

function toSearchHit(
  lecture: Lecture,
  course: Course | undefined,
  block: NoteBlock | undefined,
  snippet: string,
  rank: number,
): SearchHit {
  return {
    blockId: block?.id ?? lecture.id,
    lectureId: lecture.id,
    lectureTitle: lecture.title,
    courseId: lecture.courseId,
    courseTitle: course?.title ?? 'Course',
    blockType: block?.type ?? 'h1',
    snippet,
    audioStartMs: block?.audioStartMs ?? 0,
    rank,
  };
}

export interface NotebookStoredSecrets {
  apiKey: string;
  cfAccessClientSecret: string;
}

export interface NotebookPersistedSnapshot {
  schemaVersion: number;
  courses: Course[];
  lectures: Lecture[];
  blocksByLecture: Record<string, NoteBlock[]>;
  qaByLecture: Record<string, QaTurn[]>;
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
  secretsFromFallbackDefault?: boolean;
  needsSaveSnapshot?: boolean;
  needsSaveSecrets?: boolean;
}

export interface NotebookPersistenceAdapter {
  load(defaults: NotebookPersistenceDefaults): NotebookPersistenceLoadResult;
  saveSnapshot(snapshot: NotebookPersistedSnapshot): void;
  saveSecrets(secrets: NotebookStoredSecrets): void;
  setUserScope?(userId: string | null): void;
  clearActiveSecrets?(): void;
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

export class InMemoryNotebookPersistence implements NotebookPersistenceAdapter {
  private readonly snapshotsByScope = new Map<string, NotebookPersistedSnapshot>();
  private readonly secretsByScope = new Map<string, NotebookStoredSecrets>();
  private scopeKey = '__default__';

  setUserScope(userId: string | null): void {
    this.scopeKey =
      typeof userId === 'string' && userId.trim().length > 0
        ? `user:${userId.trim()}`
        : '__default__';
  }

  load(defaults: NotebookPersistenceDefaults): NotebookPersistenceLoadResult {
    const isUserScoped = this.scopeKey !== '__default__';
    let snapshot = this.snapshotsByScope.get(this.scopeKey) ?? null;
    if (!snapshot) {
      snapshot = {
        schemaVersion: NOTEBOOK_SCHEMA_VERSION,
        courses: [],
        lectures: [],
        blocksByLecture: {},
        qaByLecture: {},
        activeCourseId: null,
        activeLectureId: null,
        theme: defaults.theme,
        endpoint: { ...defaults.endpoint },
        preferences: { ...defaults.preferences },
        vaultStatus: 'ok',
        revision: 1,
      };
      this.snapshotsByScope.set(this.scopeKey, snapshot);
    }
    let secrets = this.secretsByScope.get(this.scopeKey) ?? null;
    if (!secrets) {
      secrets = isUserScoped
        ? { apiKey: '', cfAccessClientSecret: '' }
        : { ...defaults.secrets };
      this.secretsByScope.set(this.scopeKey, secrets);
    }
    return {
      snapshot,
      secrets: { ...secrets },
    };
  }

  saveSnapshot(snapshot: NotebookPersistedSnapshot): void {
    this.snapshotsByScope.set(this.scopeKey, snapshot);
  }

  saveSecrets(secrets: NotebookStoredSecrets): void {
    this.secretsByScope.set(this.scopeKey, { ...secrets });
  }

  clearActiveSecrets(): void {
    this.secretsByScope.delete(this.scopeKey);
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
    thinkingEffortMode: overrides?.thinkingEffortMode ?? 'model-default',
    customThinkingEffort: overrides?.customThinkingEffort ?? '',
  };
}

export class NotebookStore {
  private readonly persistence: NotebookPersistenceAdapter;
  private readonly persistenceDefaults: NotebookPersistenceDefaults;
  private readonly clock: () => number;
  private state: NotebookPersistedSnapshot;
  private secrets: NotebookStoredSecrets;
  private secretWriteEpoch = 0;
  private secretsFromFallbackDefault = false;
  private refinement: RefinementStatus = {
    lectureId: null,
    phase: 'idle',
    label: '',
    progress: 0,
  };
  private searchQuery = '';
  private searchHits: SearchHit[] = [];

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
    this.persistenceDefaults = defaults;

    const loaded = this.persistence.load(defaults);
    this.state = {
      ...loaded.snapshot,
      endpoint: { ...loaded.snapshot.endpoint },
      preferences: normalizeStudioPreferences(loaded.snapshot.preferences, defaults.preferences),
      vaultStatus: loaded.snapshot.vaultStatus === 'corrupted' ? 'corrupted' : 'ok',
    };
    for (const [lectureId, blocks] of Object.entries(this.state.blocksByLecture)) {
      persistPrivateNoteLineage(lectureId, blocks);
    }
    this.secrets = {
      apiKey: loaded.secrets.apiKey,
      cfAccessClientSecret: loaded.secrets.cfAccessClientSecret,
    };
    this.secretsFromFallbackDefault = loaded.secretsFromFallbackDefault === true;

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

  getSecretWriteEpoch(): number {
    return this.secretWriteEpoch;
  }

  areSecretsFromFallbackDefault(): boolean {
    return this.secretsFromFallbackDefault;
  }

  /**
   * Hydrates persisted browser vault secrets ONLY if no newer user secret write
   * occurred since `expectedEpoch` was captured. Does NOT echo cleartext back to
   * sessionStorage.
   */
  hydratePersistedSecrets(secrets: NotebookStoredSecrets, expectedEpoch: number): boolean {
    if (expectedEpoch !== this.secretWriteEpoch) return false;
    this.secrets = {
      apiKey: secrets.apiKey,
      cfAccessClientSecret: secrets.cfAccessClientSecret,
    };
    this.secretsFromFallbackDefault = false;
    if (this.state.vaultStatus === 'corrupted') {
      this.state.vaultStatus = 'ok';
    }
    return true;
  }

  markVaultCorruptedIfUnchanged(expectedEpoch: number): boolean {
    if (expectedEpoch !== this.secretWriteEpoch) return false;
    this.state.vaultStatus = 'corrupted';
    return true;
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
      thinkingEffortMode: this.state.endpoint.thinkingEffortMode ?? 'model-default',
      customThinkingEffort: this.state.endpoint.customThinkingEffort ?? '',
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
    if (this.refinement.lectureId === lectureId) {
      this.refinement = { lectureId: null, phase: 'idle', label: '', progress: 0 };
    }
    if (this.state.activeLectureId === lectureId) {
      const fallback = this.state.lectures.find((l) => l.courseId === this.state.activeCourseId);
      this.state.activeLectureId = fallback?.id ?? null;
    }
    this.state.revision += 1;
    this.persistSnapshot();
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
      contentMd: 'Audio clip',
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
   * Apply incoming block deltas while strictly preserving `user_locked` blocks
   * unless `allowUserLocked` is explicitly enabled for a direct user-commanded Ask AI edit.
   */
  applyBlockDeltas(
    lectureId: string,
    deltas: readonly BlockDelta[],
    options?: { allowUserLocked?: boolean },
  ): BlockDelta[] {
    if (deltas.length === 0) return [];
    const current = [...this.getBlocks(lectureId)];
    const initialIds = new Set(current.map((b) => b.id));
    const lockedIds = options?.allowUserLocked
      ? new Set<string>()
      : new Set(current.filter((b) => b.status === 'user_locked').map((b) => b.id));
    const retractedInBatch = new Set<string>();
    const deferredSameIdInsert = new Map<string, Extract<BlockDelta, { type: 'insert' }>>();
    const lastRetractIndexById = new Map<string, number>();
    for (let i = 0; i < deltas.length; i += 1) {
      const candidate = deltas[i]!;
      if (candidate.type === 'retract') {
        lastRetractIndexById.set(candidate.blockId, i);
      }
    }
    const applied: BlockDelta[] = [];

    for (let deltaIdx = 0; deltaIdx < deltas.length; deltaIdx += 1) {
      const delta = deltas[deltaIdx]!;
      switch (delta.type) {
        case 'insert': {
          if (lockedIds.has(delta.block.id)) {
            break;
          }
          if (current.some((b) => b.id === delta.block.id)) {
            if (
              initialIds.has(delta.block.id) &&
              (lastRetractIndexById.get(delta.block.id) ?? -1) > deltaIdx
            ) {
              deferredSameIdInsert.set(delta.block.id, delta);
            }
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
          if (retractedInBatch.delete(inserted.id)) {
            if (initialIds.has(inserted.id)) {
              for (let j = applied.length - 1; j >= 0; j -= 1) {
                const prev = applied[j]!;
                if (prev.type === 'retract' && prev.blockId === inserted.id) {
                  applied.splice(j, 1);
                }
              }
              applied.push({ type: 'update', block: inserted });
            } else {
              let updatedReplace = false;
              for (let j = applied.length - 1; j >= 0; j -= 1) {
                const prev = applied[j]!;
                if (prev.type === 'retract' && prev.blockId === inserted.id) {
                  applied.splice(j, 1);
                } else if (prev.type === 'replace' && prev.replacement.id === inserted.id) {
                  if (!updatedReplace) {
                    applied[j] = { ...prev, replacement: inserted };
                    updatedReplace = true;
                  }
                } else if (
                  (prev.type === 'insert' || prev.type === 'update') &&
                  prev.block.id === inserted.id
                ) {
                  applied.splice(j, 1);
                }
              }
              if (!updatedReplace) {
                applied.push({ ...delta, block: inserted });
              }
            }
          } else {
            applied.push({ ...delta, block: inserted });
          }
          break;
        }
        case 'update': {
          if (lockedIds.has(delta.block.id) && delta.block.status !== 'user_locked') {
            break;
          }
          deferredSameIdInsert.delete(delta.block.id);
          const idx = current.findIndex((b) => b.id === delta.block.id);
          if (idx >= 0) current[idx] = delta.block;
          else current.push(delta.block);
          if (retractedInBatch.delete(delta.block.id)) {
            for (let j = applied.length - 1; j >= 0; j -= 1) {
              const prev = applied[j]!;
              if (prev.type === 'retract' && prev.blockId === delta.block.id) {
                applied.splice(j, 1);
              }
            }
          }
          if (delta.block.status === 'user_locked') lockedIds.add(delta.block.id);
          applied.push(delta);
          break;
        }
        case 'retract': {
          if (lockedIds.has(delta.blockId)) break;
          const idx = current.findIndex((b) => b.id === delta.blockId);
          if (idx >= 0) {
            const pendingInsert = deferredSameIdInsert.get(delta.blockId);
            if (pendingInsert) {
              if (deltaIdx < (lastRetractIndexById.get(delta.blockId) ?? deltaIdx)) {
                break;
              }
              deferredSameIdInsert.delete(delta.blockId);
              const existing = current[idx]!;
              current.splice(idx, 1);
              const afterIdx = pendingInsert.afterBlockId
                ? current.findIndex((b) => b.id === pendingInsert.afterBlockId)
                : -1;
              const sortKey =
                pendingInsert.block.sortKey && pendingInsert.block.sortKey.length > 0
                  ? pendingInsert.block.sortKey
                  : afterIdx >= 0
                    ? betweenSortKey(
                        current[afterIdx]!.sortKey,
                        current[afterIdx + 1]?.sortKey ?? null,
                      )
                    : existing.sortKey;
              const updated: NoteBlock = { ...pendingInsert.block, sortKey };
              if (afterIdx >= 0) {
                current.splice(afterIdx + 1, 0, updated);
              } else if (
                pendingInsert.block.sortKey &&
                pendingInsert.block.sortKey.length > 0 &&
                current.length > 0
              ) {
                const sortPos = current.findIndex(
                  (b) => b.sortKey.length > 0 && updated.sortKey < b.sortKey,
                );
                if (sortPos >= 0) {
                  current.splice(sortPos, 0, updated);
                } else {
                  current.push(updated);
                }
              } else {
                current.splice(idx, 0, updated);
              }
              if (updated.status === 'user_locked') lockedIds.add(updated.id);
              applied.push({ type: 'update', block: updated });
            } else {
              current.splice(idx, 1);
              retractedInBatch.add(delta.blockId);
              applied.push(delta);
            }
          }
          break;
        }
        case 'replace': {
          if (lockedIds.has(delta.retractedBlockId) || lockedIds.has(delta.replacement.id)) {
            break;
          }
          const idx = current.findIndex((b) => b.id === delta.retractedBlockId);
          if (idx < 0) {
            break;
          }
          const existing = current[idx]!;
          const replacement: NoteBlock =
            delta.replacement.sortKey && delta.replacement.sortKey.length > 0
              ? delta.replacement
              : { ...delta.replacement, sortKey: existing.sortKey };
          if (delta.retractedBlockId === replacement.id) {
            deferredSameIdInsert.delete(replacement.id);
            current[idx] = replacement;
            if (replacement.status === 'user_locked') lockedIds.add(replacement.id);
            applied.push({ type: 'update', block: replacement });
            break;
          }
          if (current.some((b) => b.id === replacement.id)) {
            break;
          }
          deferredSameIdInsert.delete(delta.retractedBlockId);
          deferredSameIdInsert.delete(replacement.id);
          retractedInBatch.delete(replacement.id);
          current.splice(idx, 1, replacement);
          if (replacement.status === 'user_locked') lockedIds.add(replacement.id);
          applied.push({ ...delta, replacement });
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
        if (isScreenCaptureBlock(block)) {
          const captureText = getScreenCaptureSearchText(block);
          if (captureText && foldVietnameseText(captureText).includes(q)) {
            matchedBlockInLecture = true;
            hits.push(
              toSearchHit(lec, course, block, buildSearchSnippet(captureText), hits.length + 1),
            );
          }
          continue;
        }
        if (foldVietnameseText(decodeMarkdownText(block.contentMd)).includes(q)) {
          matchedBlockInLecture = true;
          hits.push(toSearchHit(lec, course, block, buildSearchSnippet(block.contentMd), hits.length + 1));
        }
      }

      if (titleMatched && !matchedBlockInLecture) {
        const firstBlock = blocks[0];
        const firstText =
          firstBlock && isScreenCaptureBlock(firstBlock)
            ? getScreenCaptureSearchText(firstBlock) || escapeMarkdownText(lec.title)
            : (firstBlock?.contentMd ?? escapeMarkdownText(lec.title));
        const snippet = buildSearchSnippet(firstText);
        hits.push(toSearchHit(lec, course, firstBlock, snippet, hits.length + 1));
      }
    }

    const bounded = hits.slice(0, 40);
    this.searchHits = bounded;
    return bounded;
  }

  searchTasks(): SearchHit[] {
    const candidates: Array<{ block: NoteBlock; lecture: Lecture; course: Course | undefined }> = [];
    for (const lecture of this.state.lectures) {
      const course = this.state.courses.find((candidate) => candidate.id === lecture.courseId);
      for (const block of this.getActiveBlocks(lecture.id)) {
        if (isScreenCaptureBlock(block)) continue;
        if (hasTaskLine(block.contentMd, block.type)) {
          candidates.push({ block, lecture, course });
        }
      }
    }
    return candidates
      .sort((a, b) => {
        const byRecency = b.block.updatedAt - a.block.updatedAt;
        if (byRecency || a.block.id === b.block.id) return byRecency;
        return a.block.id < b.block.id ? -1 : 1;
      })
      .slice(0, 200)
      .map(({ block, lecture, course }) => toSearchHit(lecture, course, block, block.contentMd, 0));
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
      thinkingEffortMode:
        config.thinkingEffortMode !== undefined
          ? config.thinkingEffortMode
          : this.state.endpoint.thinkingEffortMode,
      customThinkingEffort:
        config.customThinkingEffort !== undefined
          ? config.customThinkingEffort
          : this.state.endpoint.customThinkingEffort,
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
      this.secretWriteEpoch += 1;
      this.secretsFromFallbackDefault = false;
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
      thinkingEffortMode:
        cfg.thinkingEffortMode !== undefined ? cfg.thinkingEffortMode : base.thinkingEffortMode,
      customThinkingEffort:
        cfg.customThinkingEffort !== undefined ? cfg.customThinkingEffort : base.customThinkingEffort,
      apiKey,
      cfAccessClientSecret,
      hasApiKey: apiKey.trim().length > 0,
      hasCfAccess: cfAccessClientSecret.trim().length > 0,
    };
  }

  resetVault(): void {
    this.secretWriteEpoch += 1;
    this.secretsFromFallbackDefault = false;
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
        thinkingEffortMode: settings.thinkingEffortMode ?? 'model-default',
        customThinkingEffort: settings.customThinkingEffort ?? '',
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
    this.state.activeCourseId = demo.courses[0]?.id ?? null;
    this.state.activeLectureId = demo.lectures[0]?.id ?? null;
    this.state.revision = Math.max(1, this.state.revision);
    this.refinement = { lectureId: null, phase: 'idle', label: '', progress: 0 };
    this.searchQuery = '';
    this.searchHits = [];
    this.persistSnapshot();
  }

  resetEmptyState(): void {
    this.state.courses = [];
    this.state.lectures = [];
    this.state.blocksByLecture = {};
    this.state.qaByLecture = {};
    this.state.activeCourseId = null;
    this.state.activeLectureId = null;
    this.state.revision = 0;
    this.refinement = { lectureId: null, phase: 'idle', label: '', progress: 0 };
    this.searchQuery = '';
    this.searchHits = [];
    this.persistSnapshot();
  }

  /**
   * Clears in-memory document state and BYOK secrets during sign-out or account switch
   * WITHOUT overwriting the signed-out user's scoped local notebook persistence.
   */
  clearDocumentDataInMemory(): void {
    this.state.courses = [];
    this.state.lectures = [];
    this.state.blocksByLecture = {};
    this.state.qaByLecture = {};
    this.state.activeCourseId = null;
    this.state.activeLectureId = null;
    this.state.endpoint = { ...this.persistenceDefaults.endpoint };
    this.state.revision = 0;
    this.secrets = { apiKey: '', cfAccessClientSecret: '' };
    this.persistence.clearActiveSecrets?.();
    this.persistence.setUserScope?.(null);
    this.refinement = { lectureId: null, phase: 'idle', label: '', progress: 0 };
    this.searchQuery = '';
    this.searchHits = [];
  }

  /**
   * Switches persistence to a strict per-user namespace and reloads only that user's
   * isolated local cache and secrets (completely empty for a brand-new or fresh-browser account).
   */
  setPersistenceUserScope(userId: string | null): void {
    this.persistence.setUserScope?.(userId);
    const loaded = this.persistence.load(this.persistenceDefaults);
    this.state = {
      ...loaded.snapshot,
      endpoint: { ...loaded.snapshot.endpoint },
      preferences: normalizeStudioPreferences(
        loaded.snapshot.preferences,
        this.persistenceDefaults.preferences,
      ),
      vaultStatus: loaded.snapshot.vaultStatus === 'corrupted' ? 'corrupted' : 'ok',
    };
    this.secrets = {
      apiKey: loaded.secrets.apiKey,
      cfAccessClientSecret: loaded.secrets.cfAccessClientSecret,
    };
    this.refinement = { lectureId: null, phase: 'idle', label: '', progress: 0 };
    this.searchQuery = '';
    this.searchHits = [];
    for (const [lectureId, blocks] of Object.entries(this.state.blocksByLecture)) {
      persistPrivateNoteLineage(lectureId, blocks);
    }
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

  // ─── Cloud Op-Log Synchronization Helpers ──────────────────────────────────

  applyRebalanceKeyMap(lectureId: string, keyMap: Readonly<Record<string, string>>): boolean {
    const blocks = this.state.blocksByLecture[lectureId];
    if (!blocks || blocks.length === 0) return false;
    let changed = false;
    const nextBlocks = blocks.map((block) => {
      const nextKey = keyMap[block.id];
      if (typeof nextKey === 'string' && nextKey.length > 0 && nextKey !== block.sortKey) {
        changed = true;
        return { ...block, sortKey: nextKey };
      }
      return block;
    });
    if (!changed) return false;
    nextBlocks.sort((a, b) =>
      a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    this.state.blocksByLecture[lectureId] = nextBlocks;
    this.state.revision += 1;
    this.persistSnapshot();
    return true;
  }

  applyRemoteSyncOps(
    ops: readonly CloudSyncOpRecord[],
    options?: { activeRecordingLectureId?: string | null },
  ): {
    changed: boolean;
    preferencesChanged: boolean;
  } {
    if (ops.length === 0) {
      return { changed: false, preferencesChanged: false };
    }
    const activeRecordingLectureId = options?.activeRecordingLectureId ?? null;
    let changed = false;
    let preferencesChanged = false;
    const touchedLectures = new Set<string>();
    const demotedRemoteRecordingOps = new Map<string, number>();

    const getMutableBlocks = (lectureId: string): NoteBlock[] => {
      let existing = this.state.blocksByLecture[lectureId];
      if (!existing) {
        existing = [];
        this.state.blocksByLecture[lectureId] = existing;
      }
      return existing;
    };

    const isBlockStatus = (value: unknown): value is NoteBlock['status'] =>
      value === 'draft' || value === 'stable' || value === 'retracted' || value === 'user_locked';

    const isAiProtectedBlock = (block: NoteBlock): boolean =>
      block.status === 'user_locked' || isScreenCaptureBlock(block);

    const resolveRemoteBlockStatus = (
      rawStatus: unknown,
      actor: CloudSyncOpRecord['actor'],
      fallback: NoteBlock['status'],
    ): NoteBlock['status'] => {
      const status = isBlockStatus(rawStatus) ? rawStatus : fallback;
      if (actor === 'ai_synthesis' && status === 'user_locked') {
        return 'stable';
      }
      return status;
    };

    const isLectureStatus = (value: unknown): value is Lecture['status'] =>
      value === 'RECORDING' || value === 'PAUSED' || value === 'COMPLETED';

    for (const op of ops) {
      const p = op.payload ?? {};
      switch (op.opKind) {
        case 'upsert_course': {
          const idx = this.state.courses.findIndex((c) => c.id === op.entityId);
          const prev = idx >= 0 ? this.state.courses[idx]! : null;
          const nextCourse: Course = {
            id: op.entityId,
            title:
              typeof p.title === 'string' && p.title.trim().length > 0
                ? p.title.trim()
                : prev?.title ?? 'Untitled Course',
            colorHex:
              typeof p.colorHex === 'string' && p.colorHex.trim().length > 0
                ? p.colorHex.trim()
                : prev?.colorHex ?? '#2563EB',
            glossaryHint:
              typeof p.glossaryHint === 'string' ? p.glossaryHint : prev?.glossaryHint ?? '',
            createdAt: prev?.createdAt ?? op.createdAt,
            updatedAt: Math.max(prev?.updatedAt ?? 0, op.createdAt),
          };
          if (idx >= 0) {
            this.state.courses = this.state.courses.map((c, i) => (i === idx ? nextCourse : c));
          } else {
            this.state.courses = [nextCourse, ...this.state.courses];
            if (!this.state.activeCourseId) {
              this.state.activeCourseId = nextCourse.id;
            }
          }
          changed = true;
          break;
        }
        case 'delete_course': {
          if (!this.state.courses.some((c) => c.id === op.entityId)) break;
          const removedLectureIds = this.state.lectures
            .filter((l) => l.courseId === op.entityId)
            .map((l) => l.id);
          for (const lecId of removedLectureIds) {
            delete this.state.blocksByLecture[lecId];
            delete this.state.qaByLecture[lecId];
            touchedLectures.delete(lecId);
            demotedRemoteRecordingOps.delete(lecId);
          }
          this.state.lectures = this.state.lectures.filter((l) => l.courseId !== op.entityId);
          this.state.courses = this.state.courses.filter((c) => c.id !== op.entityId);
          if (this.state.activeCourseId === op.entityId) {
            this.state.activeCourseId = this.state.courses[0]?.id ?? null;
            const nextLec = this.state.lectures.find((l) => l.courseId === this.state.activeCourseId);
            this.state.activeLectureId = nextLec?.id ?? null;
          }
          changed = true;
          break;
        }
        case 'upsert_lecture': {
          const lecId = op.entityId || op.lectureId;
          if (!lecId) break;
          const idx = this.state.lectures.findIndex((l) => l.id === lecId);
          const prev = idx >= 0 ? this.state.lectures[idx]! : null;
          const courseId =
            typeof p.courseId === 'string' && p.courseId.trim().length > 0
              ? p.courseId.trim()
              : prev?.courseId ?? this.state.activeCourseId ?? this.state.courses[0]?.id ?? 'course-default';
          if (!this.state.courses.some((c) => c.id === courseId)) {
            this.state.courses = [
              ...this.state.courses,
              {
                id: courseId,
                title: courseId === 'course-default' ? 'General Course' : courseId,
                colorHex: '#2563EB',
                glossaryHint: '',
                createdAt: op.createdAt,
                updatedAt: op.createdAt,
              },
            ];
          }
          const startedAt =
            typeof p.startedAt === 'number' && Number.isFinite(p.startedAt)
              ? p.startedAt
              : prev?.startedAt ?? op.createdAt;
          let endedAt: number | null =
            p.endedAt === null
              ? null
              : typeof p.endedAt === 'number' && Number.isFinite(p.endedAt)
                ? p.endedAt
                : prev?.endedAt ?? null;
          let status: Lecture['status'] = isLectureStatus(p.status)
            ? p.status
            : prev?.status ?? 'COMPLETED';

          const hasFinitePayloadEndedAt =
            typeof p.endedAt === 'number' && Number.isFinite(p.endedAt);

          if (status === 'RECORDING' && lecId !== activeRecordingLectureId) {
            if (hasFinitePayloadEndedAt) {
              status = 'COMPLETED';
              const payloadEndedAt = p.endedAt as number;
              endedAt =
                prev?.status === 'COMPLETED' && prev.endedAt !== null
                  ? Math.max(prev.endedAt, payloadEndedAt)
                  : payloadEndedAt;
              demotedRemoteRecordingOps.delete(lecId);
            } else if (
              prev?.status === 'COMPLETED' &&
              prev.endedAt !== null &&
              prev.endedAt >= startedAt
            ) {
              status = 'COMPLETED';
              endedAt = prev.endedAt;
              demotedRemoteRecordingOps.delete(lecId);
            } else if (activeRecordingLectureId !== null) {
              status = 'COMPLETED';
              endedAt = prev?.endedAt ?? op.createdAt;
              demotedRemoteRecordingOps.delete(lecId);
            } else {
              status = 'PAUSED';
              demotedRemoteRecordingOps.set(lecId, op.createdAt);
            }
          } else if (status !== 'RECORDING') {
            demotedRemoteRecordingOps.delete(lecId);
          }

          const nextLecture: Lecture = {
            id: lecId,
            courseId,
            title:
              typeof p.title === 'string' && p.title.trim().length > 0
                ? p.title.trim()
                : prev?.title ?? 'Untitled Session',
            startedAt,
            endedAt,
            durationMs:
              typeof p.durationMs === 'number' && Number.isFinite(p.durationMs) && p.durationMs >= 0
                ? p.durationMs
                : prev?.durationMs ?? 0,
            audioPath:
              typeof p.audioPath === 'string' && p.audioPath.length > 0
                ? p.audioPath
                : prev?.audioPath ?? '',
            status,
          };
          if (idx >= 0) {
            this.state.lectures = this.state.lectures.map((l, i) => (i === idx ? nextLecture : l));
          } else {
            this.state.lectures = [nextLecture, ...this.state.lectures];
            if (!this.state.blocksByLecture[lecId]) {
              this.state.blocksByLecture[lecId] = [];
            }
            if (!this.state.activeCourseId) {
              this.state.activeCourseId = nextLecture.courseId;
            }
            if (!this.state.activeLectureId && this.state.activeCourseId === nextLecture.courseId) {
              this.state.activeLectureId = nextLecture.id;
            }
          }
          if (typeof p.starred === 'boolean') {
            applyRemoteStarredLecture(lecId, p.starred);
          }
          if (Array.isArray(p.privateNoteBlockIds)) {
            applyRemotePrivateNoteSettings(
              lecId,
              p.privateNoteBlockIds,
              Array.isArray(p.publicNoteBlockIds) ? p.publicNoteBlockIds : [],
            );
          }
          changed = true;
          break;
        }
        case 'delete_lecture': {
          const lecId = op.entityId || op.lectureId;
          if (!lecId || !this.state.lectures.some((l) => l.id === lecId)) break;
          this.state.lectures = this.state.lectures.filter((l) => l.id !== lecId);
          delete this.state.blocksByLecture[lecId];
          delete this.state.qaByLecture[lecId];
          touchedLectures.delete(lecId);
          demotedRemoteRecordingOps.delete(lecId);
          if (this.state.activeLectureId === lecId) {
            const fallback = this.state.lectures.find((l) => l.courseId === this.state.activeCourseId);
            this.state.activeLectureId = fallback?.id ?? null;
          }
          changed = true;
          break;
        }
        case 'update_preferences': {
          this.state.preferences = normalizeStudioPreferences(
            p as Partial<StudioPreferences>,
            this.state.preferences,
          );
          preferencesChanged = true;
          break;
        }
        case 'insert_block': {
          if (!op.lectureId) break;
          const blocks = getMutableBlocks(op.lectureId);
          const existingIdx = blocks.findIndex((b) => b.id === op.entityId);
          if (existingIdx >= 0) {
            const prev = blocks[existingIdx]!;
            if (op.actor === 'ai_synthesis' && isAiProtectedBlock(prev)) {
              break;
            }
          }
          const sortKey =
            typeof p.sortKey === 'string' && p.sortKey.length > 0
              ? p.sortKey
              : nextFractionalSortKey(blocks[blocks.length - 1]?.sortKey ?? null);
          const nextBlock: NoteBlock = {
            id: op.entityId,
            lectureId: op.lectureId,
            sortKey,
            type: p.type ?? 'paragraph',
            contentMd: typeof p.contentMd === 'string' ? p.contentMd : '',
            codeLang: p.codeLang ?? null,
            calloutKind: p.calloutKind ?? null,
            audioStartMs:
              typeof p.audioStartMs === 'number' && Number.isFinite(p.audioStartMs)
                ? p.audioStartMs
                : 0,
            audioEndMs:
              typeof p.audioEndMs === 'number' && Number.isFinite(p.audioEndMs)
                ? p.audioEndMs
                : 0,
            status: resolveRemoteBlockStatus(
              p.status,
              op.actor,
              op.actor === 'user' ? 'user_locked' : 'draft',
            ),
            supersededBy: p.supersededBy ?? null,
            revision: op.resultingRevision ?? 1,
            updatedAt:
              typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt)
                ? p.updatedAt
                : op.createdAt,
          };
          if (existingIdx >= 0) {
            blocks[existingIdx] = nextBlock;
          } else {
            blocks.push(nextBlock);
          }
          touchedLectures.add(op.lectureId);
          changed = true;
          break;
        }
        case 'update_block':
        case 'user_edit_block': {
          if (!op.lectureId) break;
          if (op.opKind === 'user_edit_block' && op.actor !== 'user') break;
          const blocks = getMutableBlocks(op.lectureId);
          const idx = blocks.findIndex((b) => b.id === op.entityId);
          if (idx >= 0) {
            const prev = blocks[idx]!;
            if (op.actor === 'ai_synthesis' && isAiProtectedBlock(prev)) {
              break;
            }
            blocks[idx] = {
              ...prev,
              sortKey:
                typeof p.sortKey === 'string' && p.sortKey.length > 0 ? p.sortKey : prev.sortKey,
              type: p.type ?? prev.type,
              contentMd: typeof p.contentMd === 'string' ? p.contentMd : prev.contentMd,
              codeLang: p.codeLang !== undefined ? p.codeLang : prev.codeLang,
              calloutKind: p.calloutKind !== undefined ? p.calloutKind : prev.calloutKind,
              audioStartMs:
                typeof p.audioStartMs === 'number' && Number.isFinite(p.audioStartMs)
                  ? p.audioStartMs
                  : prev.audioStartMs,
              audioEndMs:
                typeof p.audioEndMs === 'number' && Number.isFinite(p.audioEndMs)
                  ? p.audioEndMs
                  : prev.audioEndMs,
              status:
                op.opKind === 'user_edit_block'
                  ? 'user_locked'
                  : resolveRemoteBlockStatus(p.status, op.actor, prev.status),
              revision: op.resultingRevision ?? prev.revision + 1,
              updatedAt:
                typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt)
                  ? p.updatedAt
                  : op.createdAt,
            };
            touchedLectures.add(op.lectureId);
            changed = true;
          } else if (typeof p.contentMd === 'string') {
            blocks.push({
              id: op.entityId,
              lectureId: op.lectureId,
              sortKey:
                typeof p.sortKey === 'string' && p.sortKey.length > 0
                  ? p.sortKey
                  : nextFractionalSortKey(blocks[blocks.length - 1]?.sortKey ?? null),
              type: p.type ?? 'paragraph',
              contentMd: p.contentMd,
              codeLang: p.codeLang ?? null,
              calloutKind: p.calloutKind ?? null,
              audioStartMs: typeof p.audioStartMs === 'number' ? p.audioStartMs : 0,
              audioEndMs: typeof p.audioEndMs === 'number' ? p.audioEndMs : 0,
              status:
                op.opKind === 'user_edit_block'
                  ? 'user_locked'
                  : resolveRemoteBlockStatus(p.status, op.actor, 'stable'),
              supersededBy: null,
              revision: op.resultingRevision ?? 1,
              updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : op.createdAt,
            });
            touchedLectures.add(op.lectureId);
            changed = true;
          }
          break;
        }
        case 'unlock_block': {
          if (!op.lectureId || op.actor !== 'user') break;
          const blocks = getMutableBlocks(op.lectureId);
          const idx = blocks.findIndex((b) => b.id === op.entityId);
          if (idx >= 0 && blocks[idx]!.status === 'user_locked') {
            blocks[idx] = {
              ...blocks[idx]!,
              status: 'stable',
              revision: op.resultingRevision ?? blocks[idx]!.revision + 1,
              updatedAt: op.createdAt,
            };
            changed = true;
          }
          break;
        }
        case 'retract_block':
        case 'delete_block': {
          if (!op.lectureId) break;
          const blocks = getMutableBlocks(op.lectureId);
          const idx = blocks.findIndex((b) => b.id === op.entityId);
          if (idx < 0) break;
          if (op.actor === 'ai_synthesis' && isAiProtectedBlock(blocks[idx]!)) {
            break;
          }
          blocks.splice(idx, 1);
          changed = true;
          break;
        }
        case 'replace_block': {
          if (!op.lectureId || !p.replacement) break;
          const blocks = getMutableBlocks(op.lectureId);
          const oldIdx = blocks.findIndex((b) => b.id === op.entityId);
          if (oldIdx >= 0 && op.actor === 'ai_synthesis' && isAiProtectedBlock(blocks[oldIdx]!)) {
            break;
          }
          const prev = oldIdx >= 0 ? blocks[oldIdx]! : null;
          const rep = p.replacement;
          const nextBlock: NoteBlock = {
            id: rep.id,
            lectureId: op.lectureId,
            sortKey:
              typeof rep.sortKey === 'string' && rep.sortKey.length > 0
                ? rep.sortKey
                : prev?.sortKey ?? nextFractionalSortKey(blocks[blocks.length - 1]?.sortKey ?? null),
            type: rep.type ?? prev?.type ?? 'paragraph',
            contentMd: typeof rep.contentMd === 'string' ? rep.contentMd : prev?.contentMd ?? '',
            codeLang: rep.codeLang !== undefined ? rep.codeLang : prev?.codeLang ?? null,
            calloutKind: rep.calloutKind !== undefined ? rep.calloutKind : prev?.calloutKind ?? null,
            audioStartMs:
              typeof rep.audioStartMs === 'number' ? rep.audioStartMs : prev?.audioStartMs ?? 0,
            audioEndMs:
              typeof rep.audioEndMs === 'number' ? rep.audioEndMs : prev?.audioEndMs ?? 0,
            status: resolveRemoteBlockStatus(rep.status, op.actor, 'stable'),
            supersededBy: null,
            revision: op.resultingRevision ?? 1,
            updatedAt: op.createdAt,
          };
          const existingRepIdx = blocks.findIndex((b) => b.id === rep.id);
          if (oldIdx >= 0) {
            if (existingRepIdx >= 0 && existingRepIdx !== oldIdx) {
              if (op.actor === 'ai_synthesis' && isAiProtectedBlock(blocks[existingRepIdx]!)) {
                break;
              }
              blocks.splice(oldIdx, 1);
              const adjustedRepIdx = existingRepIdx > oldIdx ? existingRepIdx - 1 : existingRepIdx;
              blocks[adjustedRepIdx] = nextBlock;
            } else {
              blocks.splice(oldIdx, 1, nextBlock);
            }
          } else if (existingRepIdx >= 0) {
            if (op.actor === 'ai_synthesis' && isAiProtectedBlock(blocks[existingRepIdx]!)) {
              break;
            }
            blocks[existingRepIdx] = nextBlock;
          } else {
            blocks.push(nextBlock);
          }
          touchedLectures.add(op.lectureId);
          changed = true;
          break;
        }
        case 'rebalance_lecture_keys': {
          if (!op.lectureId || !p.keyMap) break;
          const blocks = this.state.blocksByLecture[op.lectureId];
          if (!blocks || blocks.length === 0) break;
          let rebalanced = false;
          for (let i = 0; i < blocks.length; i += 1) {
            const nextKey = p.keyMap[blocks[i]!.id];
            if (typeof nextKey === 'string' && nextKey.length > 0 && nextKey !== blocks[i]!.sortKey) {
              blocks[i] = { ...blocks[i]!, sortKey: nextKey };
              rebalanced = true;
            }
          }
          if (rebalanced) {
            touchedLectures.add(op.lectureId);
            changed = true;
          }
          break;
        }
      }
    }

    if (demotedRemoteRecordingOps.size > 0) {
      const currentLectures = this.state.lectures;
      this.state.lectures = currentLectures.map((lec, lecIdx) => {
        const fallbackEndedAt = demotedRemoteRecordingOps.get(lec.id);
        if (fallbackEndedAt === undefined || lec.status !== 'PAUSED') return lec;
        const hasNewerLecture = currentLectures.some(
          (other, otherIdx) =>
            other.id !== lec.id &&
            (other.startedAt > lec.startedAt ||
              (other.startedAt === lec.startedAt && otherIdx < lecIdx)),
        );
        if (!hasNewerLecture) return lec;
        changed = true;
        const computedEnd = lec.startedAt + lec.durationMs;
        const safeComputedEnd = Number.isFinite(computedEnd) ? computedEnd : fallbackEndedAt;
        const resolvedEndedAt =
          lec.endedAt ??
          (Number.isFinite(fallbackEndedAt)
            ? Math.max(fallbackEndedAt, safeComputedEnd)
            : safeComputedEnd);
        return {
          ...lec,
          status: 'COMPLETED',
          endedAt: resolvedEndedAt,
        };
      });
    }

    for (const lecId of touchedLectures) {
      const blocks = this.state.blocksByLecture[lecId];
      if (blocks) {
        blocks.sort((a, b) =>
          a.sortKey < b.sortKey
            ? -1
            : a.sortKey > b.sortKey
              ? 1
              : a.id < b.id
                ? -1
                : a.id > b.id
                  ? 1
                  : 0,
        );
      }
    }

    if (changed) {
      this.state.revision += 1;
    }
    if (changed || preferencesChanged) {
      this.persistSnapshot();
    }
    return { changed, preferencesChanged };
  }

  exportBootstrapSyncOps(): CloudSyncOpInput[] {
    if (this.state.courses.length === 0 && this.state.lectures.length === 0) {
      return [];
    }
    const ops: CloudSyncOpInput[] = [];
    const starredSet = new Set(readStarredLectureIds());
    for (const course of this.state.courses) {
      ops.push({
        clientOpId: `bootstrap:course:${course.id}`.slice(0, 128),
        entityId: course.id,
        opKind: 'upsert_course',
        actor: 'user',
        payload: {
          title: course.title,
          colorHex: course.colorHex,
          glossaryHint: course.glossaryHint,
        },
      });
    }
    for (const lecture of this.state.lectures) {
      const privacy = readPrivateNoteArrays(lecture.id);
      ops.push({
        clientOpId: `bootstrap:lecture:${lecture.id}`.slice(0, 128),
        lectureId: lecture.id,
        entityId: lecture.id,
        opKind: 'upsert_lecture',
        actor: 'user',
        payload: {
          courseId: lecture.courseId,
          title: lecture.title,
          startedAt: lecture.startedAt,
          endedAt: lecture.endedAt,
          durationMs: lecture.durationMs,
          audioPath: lecture.audioPath,
          status: lecture.status,
          ...(starredSet.has(lecture.id) ? { starred: true } : {}),
          ...(privacy.marked.length > 0 || privacy.publicIds.length > 0
            ? {
                privateNoteBlockIds: privacy.marked,
                publicNoteBlockIds: privacy.publicIds,
              }
            : {}),
        },
      });
      const blocks = this.getActiveBlocks(lecture.id);
      for (const block of blocks) {
        ops.push({
          clientOpId: `bootstrap:block:${block.id}`.slice(0, 128),
          lectureId: lecture.id,
          entityId: block.id,
          opKind: 'insert_block',
          actor: block.status === 'user_locked' ? 'user' : 'ai_synthesis',
          baseRevision: 0,
          payload: {
            sortKey: block.sortKey,
            type: block.type,
            contentMd: block.contentMd,
            codeLang: block.codeLang,
            calloutKind: block.calloutKind,
            audioStartMs: block.audioStartMs,
            audioEndMs: block.audioEndMs,
            status: block.status,
            updatedAt: block.updatedAt,
          },
        });
      }
    }
    ops.push({
      clientOpId: 'bootstrap:preferences:v1',
      entityId: 'studio_preferences',
      opKind: 'update_preferences',
      actor: 'user',
      payload: { ...this.state.preferences },
    });
    return ops;
  }
}
