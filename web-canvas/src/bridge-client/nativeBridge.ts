import { clearSavedAnchor, readSavedAnchor, writeSavedAnchor } from './anchorStorage';
import {
  AndroidHostLink,
  HostLinkLegacyTransportAdapter,
  hasAndroidHostLink,
} from './androidHostLink';
import { BrowserMockAdapter } from './browserMockAdapter';
import {
  DEFAULT_STUDIO_PREFERENCES,
  type CaptureProjection,
  type CaptureSourceOption,
  type HostCapabilities,
  type HostDomain,
  type HostLink,
  type HostToWebFrame,
  type IntentRequest,
  type PlaybackProjection,
  type StudioPreferences,
  type VaultProjection,
} from './hostLink';
import { createHostRuntime, type HostRuntime } from './hostRuntime';
import { BrowserLiveAdapter } from './live-browser/browserLiveAdapter';
import { normalizeStudioPreferences } from './notebookStore';
import type { AudioCaptureMode, QaTurn, RefinementStatus, TransportPort } from './transport';
import type {
  AppSettings,
  AppTheme,
  ApplyPatchOpsPayload,
  AudioStatusPayload,
  BlockDelta,
  BlockType,
  CalloutKind,
  Course,
  ExportMode,
  ExportResultPayload,
  KotlinToWebMessage,
  Lecture,
  NoteBlock,
  PermissionKind,
  PermissionStatus,
  PlaybackProgress,
  SearchHit,
  TestConnectionResultPayload,
} from './types';
import { WebMessagePortAdapter } from './webMessagePortAdapter';

export interface BridgeState {
  hydrated: boolean;
  hydrateGeneration: number;
  courses: Course[];
  activeCourseId: string | null;
  lectures: Lecture[];
  activeLectureId: string | null;
  blocks: NoteBlock[];
  revision: number;
  theme: AppTheme;
  settings: AppSettings;
  audioStatus: AudioStatusPayload;
  permissions: PermissionStatus;
  playback: PlaybackProgress;
  liveTranscript: string;
  liveTranscriptLectureId: string | null;
  searchQuery: string;
  searchHits: SearchHit[];
  testConnectionResult: TestConnectionResultPayload | null;
  exportResult: ExportResultPayload | null;
  restoreAnchorBlockId: string | null;
  captureMode: AudioCaptureMode;
  qaTurns: QaTurn[];
  refinementStatus: RefinementStatus;
}

const IS_DEV_OR_TEST_BUILD =
  import.meta.env.DEV || import.meta.env.MODE === 'test';

const INITIAL_SETTINGS: AppSettings = {
  baseUrl: IS_DEV_OR_TEST_BUILD ? 'http://127.0.0.1:8045/v1' : '',
  apiKey: IS_DEV_OR_TEST_BUILD ? 'sk-test' : '',
  liveModel: 'gemini-4-hydrogen-low',
  consolidatorModel: 'gemini-4-hydrogen-medium',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

const INITIAL_STATE: BridgeState = {
  hydrated: false,
  hydrateGeneration: 0,
  courses: [],
  activeCourseId: null,
  lectures: [],
  activeLectureId: null,
  blocks: [],
  revision: 0,
  theme: 'light',
  settings: INITIAL_SETTINGS,
  audioStatus: {
    lectureId: null,
    captureState: 'IDLE',
    elapsedMs: 0,
    rmsDb: -60,
    pendingChunks: 0,
    isSilenced: false,
  },
  permissions: { microphoneGranted: true, notificationsGranted: true, batteryUnrestricted: true },
  playback: { lectureId: null, positionMs: 0, durationMs: 0, isPlaying: false, speed: 1.0 },
  liveTranscript: '',
  liveTranscriptLectureId: null,
  searchQuery: '',
  searchHits: [],
  testConnectionResult: null,
  exportResult: null,
  restoreAnchorBlockId: null,
  captureMode: 'mic',
  qaTurns: [],
  refinementStatus: { lectureId: null, phase: 'idle', label: '', progress: 0 },
};

export function createDefaultTransport(targetWindow?: Window): TransportPort {
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return new BrowserMockAdapter({ autoInstallHook: false });
  if (hasAndroidHostLink(win)) {
    return new HostLinkLegacyTransportAdapter(
      new AndroidHostLink({ targetWindow: win, autoSendReady: false }),
    );
  }
  const hasNativeBridge =
    typeof (win as unknown as { __keyleafNative?: unknown }).__keyleafNative !== 'undefined';
  const search = win.location?.search ?? '';
  if (hasNativeBridge || search.includes('bridge=android')) {
    return new WebMessagePortAdapter({ targetWindow: win });
  }
  if (search.includes('live=1')) {
    return new BrowserLiveAdapter({ targetWindow: win });
  }
  const isDemoOrMock = search.includes('demo=1') || search.includes('mock=1');
  const isAutomatedBrowser = win.navigator?.webdriver === true;
  const isUnitTestDom =
    targetWindow === undefined &&
    (/HappyDOM|jsdom/i.test(win.navigator?.userAgent ?? '') ||
      (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test');
  if (isDemoOrMock || isAutomatedBrowser || isUnitTestDom) {
    return new BrowserMockAdapter({ targetWindow: win });
  }
  return new BrowserLiveAdapter({ targetWindow: win });
}

function filterProtectedDeltas(current: NoteBlock[], deltas: BlockDelta[]): BlockDelta[] {
  const lockedIds = new Set(current.filter((b) => b.status === 'user_locked').map((b) => b.id));
  const safe: BlockDelta[] = [];

  for (const delta of deltas) {
    switch (delta.type) {
      case 'insert':
        if (lockedIds.has(delta.block.id)) break;
        if (delta.block.status === 'user_locked') lockedIds.add(delta.block.id);
        safe.push(delta);
        break;
      case 'update':
        if (lockedIds.has(delta.block.id) && delta.block.status !== 'user_locked') break;
        if (delta.block.status === 'user_locked') lockedIds.add(delta.block.id);
        safe.push(delta);
        break;
      case 'retract':
        if (!lockedIds.has(delta.blockId)) safe.push(delta);
        break;
      case 'replace':
        if (lockedIds.has(delta.retractedBlockId) || lockedIds.has(delta.replacement.id)) break;
        if (delta.replacement.status === 'user_locked') lockedIds.add(delta.replacement.id);
        safe.push(delta);
        break;
    }
  }
  return safe;
}

function filterStaleOutOfOrderDeltas(
  deltas: BlockDelta[],
  patchRevision: number,
  blockRevisions: Map<string, number>,
): BlockDelta[] {
  return deltas.filter((delta) => {
    switch (delta.type) {
      case 'insert':
      case 'update':
        return (blockRevisions.get(delta.block.id) ?? -1) < patchRevision;
      case 'retract':
        return (blockRevisions.get(delta.blockId) ?? -1) < patchRevision;
      case 'replace':
        return (
          (blockRevisions.get(delta.retractedBlockId) ?? -1) < patchRevision &&
          (blockRevisions.get(delta.replacement.id) ?? -1) < patchRevision
        );
    }
  });
}

function recordDeltaRevisions(
  deltas: BlockDelta[],
  patchRevision: number,
  blockRevisions: Map<string, number>,
): void {
  const bump = (id: string) => {
    if (patchRevision > (blockRevisions.get(id) ?? -1)) blockRevisions.set(id, patchRevision);
  };
  for (const delta of deltas) {
    switch (delta.type) {
      case 'insert':
      case 'update':
        bump(delta.block.id);
        break;
      case 'retract':
        bump(delta.blockId);
        break;
      case 'replace':
        bump(delta.retractedBlockId);
        bump(delta.replacement.id);
        break;
    }
  }
}

function applyBlockDeltas(current: NoteBlock[], deltas: BlockDelta[]): NoteBlock[] {
  const next = [...current];
  for (const delta of deltas) {
    switch (delta.type) {
      case 'insert': {
        if (next.some((b) => b.id === delta.block.id)) break;
        const idx = delta.afterBlockId ? next.findIndex((b) => b.id === delta.afterBlockId) : -1;
        if (idx >= 0) next.splice(idx + 1, 0, delta.block);
        else next.push(delta.block);
        break;
      }
      case 'update': {
        const idx = next.findIndex((b) => b.id === delta.block.id);
        if (idx >= 0) next[idx] = delta.block;
        else next.push(delta.block);
        break;
      }
      case 'retract': {
        const idx = next.findIndex((b) => b.id === delta.blockId);
        if (idx >= 0) next.splice(idx, 1);
        break;
      }
      case 'replace': {
        const idx = next.findIndex((b) => b.id === delta.retractedBlockId);
        if (idx >= 0) next.splice(idx, 1, delta.replacement);
        else next.push(delta.replacement);
        break;
      }
    }
  }
  return next.filter((b) => b.status !== 'retracted');
}

export type PatchListener = (patch: ApplyPatchOpsPayload) => void;

export class NativeBridge {
  private readonly transport: TransportPort;
  private state: BridgeState;
  private readonly stateListeners = new Set<() => void>();
  private readonly patchListeners = new Set<PatchListener>();
  private unsubTransport: (() => void) | null = null;
  private unsubRefinement: (() => void) | null = null;
  private anchorTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAnchorLectureId: string | null = null;
  private pendingRestoreAnchor: { lectureId: string | null; blockId: string } | null = null;
  private hydratedRevision = 0;
  private readonly appliedPatchRevisions = new Set<number>();
  private readonly blockRevisions = new Map<string, number>();
  private started = false;

  constructor(transport: TransportPort = createDefaultTransport()) {
    this.transport = transport;
    this.state = {
      ...INITIAL_STATE,
      captureMode: transport.getCaptureMode?.() ?? 'mic',
      refinementStatus: transport.getRefinementStatus?.() ?? INITIAL_STATE.refinementStatus,
    };
  }

  start(anchorBlockId: string | null = null): void {
    if (this.started) return;
    this.started = true;
    const saved = anchorBlockId === null ? readSavedAnchor() : null;
    const resolvedAnchor = anchorBlockId ?? saved?.blockId ?? null;
    this.pendingRestoreAnchor =
      anchorBlockId !== null ? { lectureId: null, blockId: anchorBlockId } : saved;
    this.transport.start?.();
    this.unsubTransport = this.transport.subscribe(this.handleKotlinMessage);
    this.unsubRefinement =
      this.transport.subscribeRefinementStatus?.((refinementStatus) => {
        this.setState({ refinementStatus });
      }) ?? null;
    this.transport.send({ type: 'Ready', payload: { anchorBlockId: resolvedAnchor } });
  }

  dispose(): void {
    this.cancelPendingAnchor();
    this.pendingRestoreAnchor = null;
    this.hydratedRevision = 0;
    this.appliedPatchRevisions.clear();
    this.blockRevisions.clear();
    this.unsubTransport?.();
    this.unsubTransport = null;
    this.unsubRefinement?.();
    this.unsubRefinement = null;
    this.transport.dispose?.();
    this.stateListeners.clear();
    this.patchListeners.clear();
    this.started = false;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  };

  getSnapshot = (): BridgeState => this.state;

  subscribePatches(listener: PatchListener): () => void {
    this.patchListeners.add(listener);
    return () => this.patchListeners.delete(listener);
  }

  selectCourse(courseId: string): void {
    this.transport.send({ type: 'SelectCourse', payload: { courseId } });
  }

  saveCourse(input: { id?: string | null; title: string; colorHex: string; glossaryHint?: string }): void {
    this.transport.send({ type: 'SaveCourse', payload: input });
  }

  deleteCourse(courseId: string): void {
    const courseLectureIds = new Set(
      this.state.lectures.filter((l) => l.courseId === courseId).map((l) => l.id),
    );
    if (this.state.activeCourseId === courseId && this.state.activeLectureId) {
      courseLectureIds.add(this.state.activeLectureId);
    }
    for (const lecId of courseLectureIds) {
      this.cancelPendingAnchor(lecId);
      clearSavedAnchor(lecId);
      if (this.pendingRestoreAnchor?.lectureId === lecId) this.pendingRestoreAnchor = null;
    }
    if (this.state.activeCourseId === courseId) {
      this.cancelPendingAnchor();
      clearSavedAnchor();
      this.pendingRestoreAnchor = null;
    }
    this.transport.send({ type: 'DeleteCourse', payload: { courseId } });
  }

  selectLecture(lectureId: string): void {
    this.transport.send({ type: 'SelectLecture', payload: { lectureId } });
  }

  deleteLecture(lectureId: string): void {
    this.cancelPendingAnchor(lectureId);
    clearSavedAnchor(lectureId);
    if (this.pendingRestoreAnchor?.lectureId === lectureId) this.pendingRestoreAnchor = null;
    this.transport.send({ type: 'DeleteLecture', payload: { lectureId } });
  }

  startLecture(courseId: string, title?: string | null): void {
    this.transport.send({ type: 'StartLecture', payload: { courseId, title: title ?? null } });
  }

  pauseLecture(lectureId: string): void {
    this.transport.send({ type: 'PauseLecture', payload: { lectureId } });
  }

  resumeLecture(lectureId: string): void {
    this.transport.send({ type: 'ResumeLecture', payload: { lectureId } });
  }

  stopLecture(lectureId: string): void {
    this.cancelPendingAnchor(lectureId);
    clearSavedAnchor(lectureId);
    if (this.pendingRestoreAnchor?.lectureId === lectureId) this.pendingRestoreAnchor = null;
    this.transport.send({ type: 'StopLecture', payload: { lectureId } });
  }

  markBlockLocallyLocked(lectureId: string, blockId: string): void {
    if (this.state.activeLectureId !== lectureId) return;
    const target = this.state.blocks.find((b) => b.id === blockId);
    if (!target || target.status === 'user_locked') return;
    this.setState({
      blocks: this.state.blocks.map((b) => (b.id === blockId ? { ...b, status: 'user_locked' } : b)),
    });
  }

  editBlock(input: {
    lectureId: string;
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }): void {
    if (
      this.state.activeLectureId === input.lectureId &&
      this.state.blocks.some((b) => b.id === input.blockId)
    ) {
      this.setState({
        blocks: this.state.blocks.map((b) =>
          b.id === input.blockId
            ? {
                ...b,
                ...(input.type ? { type: input.type } : {}),
                contentMd: input.contentMd,
                ...(input.codeLang !== undefined ? { codeLang: input.codeLang ?? null } : {}),
                status: 'user_locked',
              }
            : b,
        ),
      });
    }
    this.transport.send({ type: 'UserEditBlock', payload: input });
  }

  createBlock(input: {
    lectureId: string;
    afterBlockId?: string | null;
    type: BlockType;
    contentMd: string;
    codeLang?: string | null;
    calloutKind?: CalloutKind | null;
  }): void {
    this.transport.send({ type: 'UserCreateBlock', payload: input });
  }

  deleteBlock(lectureId: string, blockId: string): void {
    this.transport.send({ type: 'UserDeleteBlock', payload: { lectureId, blockId } });
  }

  seekAudio(lectureId: string, positionMs: number): void {
    this.transport.send({ type: 'SeekAudio', payload: { lectureId, positionMs } });
  }

  togglePlayPause(lectureId?: string | null): void {
    if (lectureId === null) {
      this.setState({ playback: { ...this.state.playback, lectureId: null, isPlaying: false } });
    }
    this.transport.send({ type: 'TogglePlayPause', payload: { lectureId } });
  }

  setPlaybackSpeed(speed: number): void {
    this.transport.send({ type: 'SetPlaybackSpeed', payload: { speed } });
  }

  search(query: string): void {
    if (query.trim().length === 0) {
      if (this.state.searchQuery.trim().length === 0) return;
      this.setState({ searchQuery: '', searchHits: [] });
      this.transport.send({ type: 'SearchQuery', payload: { query: '' } });
      return;
    }
    this.setState({ searchQuery: query });
    this.transport.send({ type: 'SearchQuery', payload: { query } });
  }

  saveSettings(settings: AppSettings): void {
    this.transport.send({ type: 'SaveSettings', payload: { settings } });
  }

  testConnection(settings?: AppSettings): void {
    this.setState({ testConnectionResult: null });
    this.transport.send({ type: 'TestConnection', payload: settings ? { settings } : {} });
  }

  setTheme(theme: AppTheme): void {
    this.setState({ theme, settings: { ...this.state.settings, theme } });
    this.transport.send({ type: 'SetTheme', payload: { theme } });
  }

  exportMarkdown(lectureId: string, mode: ExportMode): void {
    this.transport.send({ type: 'ExportMarkdown', payload: { lectureId, mode } });
  }

  canRefineNotes(): boolean {
    return typeof this.transport.polishLecture === 'function';
  }

  polishLecture(lectureId: string): Promise<boolean> {
    return this.transport.polishLecture?.(lectureId) ?? Promise.resolve(false);
  }

  rebuildLectureFromAudio(lectureId: string): Promise<boolean> {
    return this.transport.rebuildLectureFromAudio?.(lectureId) ?? Promise.resolve(false);
  }

  supportsLectureQa(): boolean {
    return Boolean(this.transport.supportsLectureQa?.());
  }

  async askLectureQuestion(lectureId: string, question: string): Promise<QaTurn[]> {
    if (!this.transport.askLectureQuestion) {
      throw new Error('Session questions are not available right now.');
    }
    const turns = await this.transport.askLectureQuestion(lectureId, question);
    if (this.state.activeLectureId === lectureId) this.setState({ qaTurns: turns });
    return turns;
  }

  clearLectureQa(lectureId: string): void {
    this.transport.clearLectureQa?.(lectureId);
    if (this.state.activeLectureId === lectureId) this.setState({ qaTurns: [] });
  }

  undoLectureQaEdit(lectureId: string, actionId: string): boolean {
    const ok = this.transport.undoLectureQaEdit?.(lectureId, actionId) ?? false;
    if (ok && this.state.activeLectureId === lectureId) {
      this.setState({ qaTurns: this.transport.getLectureQaTurns?.(lectureId) ?? [] });
    }
    return ok;
  }

  supportsMeetingAudio(): boolean {
    return Boolean(this.transport.supportsMeetingAudio?.());
  }

  setCaptureMode(mode: AudioCaptureMode): void {
    this.transport.setCaptureMode?.(mode);
    if (this.state.captureMode !== mode) this.setState({ captureMode: mode });
  }

  clearExportResult(): void {
    if (this.state.exportResult !== null) this.setState({ exportResult: null });
  }

  saveAnchor(lectureId: string, blockId: string | null): void {
    this.cancelPendingAnchor();
    this.pendingAnchorLectureId = lectureId;
    this.anchorTimer = setTimeout(() => {
      this.anchorTimer = null;
      this.pendingAnchorLectureId = null;
      if (blockId) writeSavedAnchor(lectureId, blockId);
      else clearSavedAnchor(lectureId);
      this.transport.send({ type: 'SaveAnchor', payload: { lectureId, blockId } });
    }, 300);
  }

  private cancelPendingAnchor(lectureId?: string): void {
    if (!this.anchorTimer) return;
    if (lectureId !== undefined && this.pendingAnchorLectureId !== lectureId) return;
    clearTimeout(this.anchorTimer);
    this.anchorTimer = null;
    this.pendingAnchorLectureId = null;
  }

  clearRestoreAnchor(): void {
    if (this.state.restoreAnchorBlockId !== null) this.setState({ restoreAnchorBlockId: null });
  }

  requestPermissions(kind: PermissionKind): void {
    this.transport.send({ type: 'RequestPermissions', payload: { kind } });
  }

  private setState(partial: Partial<BridgeState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.stateListeners) listener();
  }

  private readonly handleKotlinMessage = (message: KotlinToWebMessage): void => {
    switch (message.type) {
      case 'HydrateState': {
        const p = message.payload;
        const activeBlocks = p.blocks.filter((b) => b.status !== 'retracted');
        let restoreAnchorBlockId: string | null = null;
        if (this.pendingRestoreAnchor && p.activeLectureId !== null) {
          const matchesLecture =
            this.pendingRestoreAnchor.lectureId === null ||
            this.pendingRestoreAnchor.lectureId === p.activeLectureId;
          if (matchesLecture && activeBlocks.some((b) => b.id === this.pendingRestoreAnchor!.blockId)) {
            restoreAnchorBlockId = this.pendingRestoreAnchor.blockId;
          }
          this.pendingRestoreAnchor = null;
        } else if (p.activeLectureId === null) {
          this.cancelPendingAnchor();
          this.pendingRestoreAnchor = null;
          clearSavedAnchor();
        }
        this.hydratedRevision = p.revision;
        this.appliedPatchRevisions.clear();
        this.blockRevisions.clear();
        for (const b of activeBlocks) this.blockRevisions.set(b.id, b.revision);
        this.setState({
          hydrated: true,
          hydrateGeneration: this.state.hydrateGeneration + 1,
          courses: p.courses,
          activeCourseId: p.activeCourseId,
          lectures: p.lectures,
          activeLectureId: p.activeLectureId,
          blocks: activeBlocks,
          revision: p.revision,
          theme: p.theme,
          settings: p.settings,
          audioStatus: p.audioStatus,
          permissions: p.permissions,
          liveTranscript:
            p.activeLectureId === this.state.liveTranscriptLectureId ? this.state.liveTranscript : '',
          liveTranscriptLectureId: p.activeLectureId,
          restoreAnchorBlockId,
          captureMode: this.transport.getCaptureMode?.() ?? this.state.captureMode,
          qaTurns: p.activeLectureId ? (this.transport.getLectureQaTurns?.(p.activeLectureId) ?? []) : [],
        });
        break;
      }
      case 'ApplyPatchOps': {
        const p = message.payload;
        if (p.lectureId !== this.state.activeLectureId) return;
        if (p.revision <= this.hydratedRevision || this.appliedPatchRevisions.has(p.revision)) return;
        this.appliedPatchRevisions.add(p.revision);

        const freshDeltas =
          p.revision < this.state.revision
            ? filterStaleOutOfOrderDeltas(p.mutations, p.revision, this.blockRevisions)
            : p.mutations;
        const safeMutations = filterProtectedDeltas(this.state.blocks, freshDeltas);
        recordDeltaRevisions(safeMutations, p.revision, this.blockRevisions);
        this.setState({
          blocks: applyBlockDeltas(this.state.blocks, safeMutations),
          revision: Math.max(this.state.revision, p.revision),
        });
        if (safeMutations.length > 0) {
          const safePatch: ApplyPatchOpsPayload =
            safeMutations.length === p.mutations.length ? p : { ...p, mutations: safeMutations };
          for (const listener of this.patchListeners) listener(safePatch);
        }
        break;
      }
      case 'LiveTranscript':
        if (this.state.activeLectureId && message.payload.lectureId !== this.state.activeLectureId) return;
        this.setState({
          liveTranscript: message.payload.text,
          liveTranscriptLectureId: message.payload.lectureId,
        });
        break;
      case 'AudioStatus':
        this.setState({ audioStatus: message.payload });
        break;
      case 'PlaybackProgress':
        this.setState({ playback: message.payload });
        break;
      case 'SearchResults':
        if (message.payload.query.trim().length === 0) return;
        if (message.payload.query !== this.state.searchQuery) return;
        this.setState({ searchHits: message.payload.hits });
        break;
      case 'TestConnectionResult':
        this.setState({ testConnectionResult: message.payload });
        break;
      case 'ExportResult':
        this.setState({ exportResult: message.payload });
        break;
    }
  };
}

const STUDIO_PREFS_STORAGE_KEY = 'keyleaf_studio_preferences_v1';
const LEGACY_PREFS_STORAGE_KEY = 'voicenote_studio_preferences_v1';

function readLegacyBridgeStudioPreferences(
  fromSettings?: StudioPreferences,
): StudioPreferences {
  if (fromSettings) {
    return normalizeStudioPreferences(fromSettings, DEFAULT_STUDIO_PREFERENCES);
  }
  if (typeof window !== 'undefined') {
    try {
      let raw = window.localStorage.getItem(STUDIO_PREFS_STORAGE_KEY);
      let fromLegacy = false;
      if (!raw) {
        raw = window.localStorage.getItem(LEGACY_PREFS_STORAGE_KEY);
        fromLegacy = Boolean(raw);
      }
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StudioPreferences>;
        if (fromLegacy) {
          try {
            window.localStorage.setItem(STUDIO_PREFS_STORAGE_KEY, raw);
            window.localStorage.removeItem(LEGACY_PREFS_STORAGE_KEY);
          } catch {
            // Ignore storage quota errors
          }
        }
        return normalizeStudioPreferences(parsed, DEFAULT_STUDIO_PREFERENCES);
      }
    } catch {
      // Ignore storage access errors
    }
  }
  return { ...DEFAULT_STUDIO_PREFERENCES };
}

function normalizeLegacyRefinementProgress(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  if (progress > 1) return Math.min(1, Math.max(0, progress / 100));
  return Math.min(1, Math.max(0, progress));
}

/**
 * Temporary adapter allowing untouched legacy DOM tests (`<WorkspaceShell bridge={bridge} />`)
 * to execute through the 4-frame HostRuntime + 4 narrow facets until PR 1A.3d retires NativeBridge.
 */
class LegacyNativeBridgeHostLink implements HostLink {
  private readonly bridge: NativeBridge;
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly generations: Record<HostDomain, number> = {
    notebook: 0,
    capture: 0,
    playback: 0,
    vault: 0,
  };
  private unsubState: (() => void) | null = null;
  private unsubPatches: (() => void) | null = null;
  private preferences: StudioPreferences;
  private prevState: BridgeState | null = null;
  private lastTestIntentId: string | null = null;
  private lastExportIntentId: string | null = null;
  private started = false;
  private disposed = false;

  constructor(bridge: NativeBridge) {
    this.bridge = bridge;
    this.preferences = readLegacyBridgeStudioPreferences(bridge.getSnapshot().settings.preferences);
  }

  start(): void {
    if (this.disposed) return;
    if (!this.started) {
      this.started = true;
      this.unsubState = this.bridge.subscribe(() => {
        this.syncFromBridgeState(this.bridge.getSnapshot());
      });
      this.unsubPatches = this.bridge.subscribePatches((patch) => {
        this.emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: this.generations.notebook,
          domain: 'notebook',
          revision: patch.revision,
          patch: {
            lectureId: patch.lectureId,
            revision: patch.revision,
            mutations: patch.mutations,
          },
        });
      });
    }
    this.bridge.start();
    if (!this.prevState) {
      this.syncFromBridgeState(this.bridge.getSnapshot(), true);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubState?.();
    this.unsubState = null;
    this.unsubPatches?.();
    this.unsubPatches = null;
    this.listeners.clear();
  }

  subscribe(listener: (frame: HostToWebFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  send(frame: IntentRequest): void {
    if (this.disposed) return;
    switch (frame.op) {
      case 'notebook.ready':
        this.bridge.start(frame.payload.anchorBlockId ?? null);
        this.syncFromBridgeState(this.bridge.getSnapshot(), true);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.selectCourse':
        this.bridge.selectCourse(frame.payload.courseId);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.saveCourse':
        this.bridge.saveCourse(frame.payload);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.deleteCourse':
        this.bridge.deleteCourse(frame.payload.courseId);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.selectLecture':
        this.bridge.selectLecture(frame.payload.lectureId);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.deleteLecture':
        this.bridge.deleteLecture(frame.payload.lectureId);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.editBlock':
        this.bridge.editBlock(frame.payload);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.createBlock':
        this.bridge.createBlock(frame.payload);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.deleteBlock':
        this.bridge.deleteBlock(frame.payload.lectureId, frame.payload.blockId);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.search':
        this.bridge.search(frame.payload.query);
        this.replyOk(frame.intentId, {
          query: frame.payload.query,
          hits: this.bridge.getSnapshot().searchHits,
        });
        return;
      case 'notebook.exportMarkdown':
        this.lastExportIntentId = frame.intentId;
        this.bridge.exportMarkdown(frame.payload.lectureId, frame.payload.mode);
        return;
      case 'notebook.saveAnchor':
        this.bridge.saveAnchor(frame.payload.lectureId, frame.payload.blockId);
        this.replyOk(frame.intentId);
        return;
      case 'notebook.runAssistant': {
        const p = frame.payload;
        if (p.action === 'ask') {
          void this.bridge
            .askLectureQuestion(p.lectureId, p.question)
            .then((qaTurns) => {
              this.replyOk(frame.intentId, { qaTurns });
            })
            .catch((err) => {
              this.emit({
                frame: 'intent_res',
                intentId: frame.intentId,
                ok: false,
                error: {
                  code: 'NETWORK_ERROR',
                  userMessage:
                    err instanceof Error ? err.message : 'Session questions are not available right now.',
                },
              });
            });
          return;
        }
        if (p.action === 'undoQa') {
          const undone = this.bridge.undoLectureQaEdit(p.lectureId, p.actionId);
          this.replyOk(frame.intentId, { undone, qaTurns: this.bridge.getSnapshot().qaTurns });
          return;
        }
        if (p.action === 'clearQa') {
          this.bridge.clearLectureQa(p.lectureId);
          this.replyOk(frame.intentId);
          return;
        }
        if (p.action === 'polish') {
          void this.bridge.polishLecture(p.lectureId).then((updated) => {
            this.replyOk(frame.intentId, { ok: true, updated });
          });
          return;
        }
        void this.bridge.rebuildLectureFromAudio(p.lectureId).then((ok) => {
          this.replyOk(frame.intentId, { ok });
        });
        return;
      }
      case 'capture.start':
        if (frame.payload.sourceId === 'meeting_tab') {
          this.bridge.setCaptureMode('meeting');
        } else if (frame.payload.sourceId === 'mic_default') {
          this.bridge.setCaptureMode('mic');
        }
        this.bridge.startLecture(frame.payload.courseId, frame.payload.title);
        this.replyOk(frame.intentId);
        return;
      case 'capture.pause':
        this.bridge.pauseLecture(frame.payload.lectureId);
        this.replyOk(frame.intentId);
        return;
      case 'capture.resume':
        this.bridge.resumeLecture(frame.payload.lectureId);
        this.replyOk(frame.intentId);
        return;
      case 'capture.stop':
        this.bridge.stopLecture(frame.payload.lectureId);
        this.replyOk(frame.intentId);
        return;
      case 'capture.selectSource':
        this.bridge.setCaptureMode(frame.payload.sourceId === 'meeting_tab' ? 'meeting' : 'mic');
        this.replyOk(frame.intentId);
        return;
      case 'capture.requestPermissions':
        this.bridge.requestPermissions(frame.payload.kind);
        this.replyOk(frame.intentId);
        return;
      case 'playback.seek':
        this.bridge.seekAudio(frame.payload.lectureId, frame.payload.positionMs);
        this.replyOk(frame.intentId);
        return;
      case 'playback.togglePlayPause':
        this.bridge.togglePlayPause(frame.payload.lectureId);
        this.replyOk(frame.intentId);
        return;
      case 'playback.setSpeed':
        this.bridge.setPlaybackSpeed(frame.payload.speed);
        this.replyOk(frame.intentId);
        return;
      case 'vault.setTheme':
        this.bridge.setTheme(frame.payload.theme);
        this.replyOk(frame.intentId);
        return;
      case 'vault.updatePreferences': {
        this.preferences = normalizeStudioPreferences(frame.payload, this.preferences);
        if (typeof window !== 'undefined') {
          try {
            window.localStorage.setItem(STUDIO_PREFS_STORAGE_KEY, JSON.stringify(this.preferences));
            window.localStorage.removeItem(LEGACY_PREFS_STORAGE_KEY);
          } catch {
            // Ignore storage errors
          }
        }
        this.emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: this.generations.vault,
          domain: 'vault',
          patch: { preferences: { ...this.preferences } },
        });
        this.replyOk(frame.intentId);
        return;
      }
      case 'vault.updateEndpoint': {
        const cur = this.bridge.getSnapshot().settings;
        const sec = frame.payload.writeOnlySecrets;
        const next: AppSettings = {
          ...cur,
          baseUrl: frame.payload.config.baseUrl ?? cur.baseUrl,
          liveModel: frame.payload.config.liveModel ?? cur.liveModel,
          consolidatorModel: frame.payload.config.consolidatorModel ?? cur.consolidatorModel,
          cfAccessClientId: frame.payload.config.cfAccessClientId ?? cur.cfAccessClientId,
          apiKey:
            sec?.apiKey === null
              ? ''
              : typeof sec?.apiKey === 'string'
                ? sec.apiKey
                : cur.apiKey,
          cfAccessClientSecret:
            sec?.cfAccessClientSecret === null
              ? ''
              : typeof sec?.cfAccessClientSecret === 'string'
                ? sec.cfAccessClientSecret
                : cur.cfAccessClientSecret,
          ...(sec?.apiKey === null ? { clearApiKey: true } : {}),
          ...(sec?.cfAccessClientSecret === null ? { clearCfAccessSecret: true } : {}),
          theme: this.bridge.getSnapshot().theme,
        };
        this.bridge.saveSettings(next);
        this.replyOk(frame.intentId);
        return;
      }
      case 'vault.testEndpoint': {
        this.lastTestIntentId = frame.intentId;
        const cur = this.bridge.getSnapshot().settings;
        const sec = frame.payload.writeOnlySecrets;
        const candidate: AppSettings = {
          ...cur,
          baseUrl: frame.payload.config?.baseUrl ?? cur.baseUrl,
          liveModel: frame.payload.config?.liveModel ?? cur.liveModel,
          consolidatorModel: frame.payload.config?.consolidatorModel ?? cur.consolidatorModel,
          cfAccessClientId: frame.payload.config?.cfAccessClientId ?? cur.cfAccessClientId,
          apiKey:
            sec?.apiKey === null
              ? ''
              : typeof sec?.apiKey === 'string'
                ? sec.apiKey
                : cur.apiKey,
          cfAccessClientSecret:
            sec?.cfAccessClientSecret === null
              ? ''
              : typeof sec?.cfAccessClientSecret === 'string'
                ? sec.cfAccessClientSecret
                : cur.cfAccessClientSecret,
          ...(sec?.apiKey === null ? { clearApiKey: true } : {}),
          ...(sec?.cfAccessClientSecret === null ? { clearCfAccessSecret: true } : {}),
          theme: this.bridge.getSnapshot().theme,
        };
        this.bridge.testConnection(candidate);
        return;
      }
      case 'vault.reset': {
        const cur = this.bridge.getSnapshot().settings;
        this.bridge.saveSettings({
          ...cur,
          apiKey: '',
          cfAccessClientSecret: '',
          hasApiKey: false,
          hasCfAccess: false,
          vaultStatus: 'ok',
          clearApiKey: true,
          clearCfAccessSecret: true,
        });
        this.replyOk(frame.intentId);
        return;
      }
    }
  }

  private buildCaptureSources(): CaptureSourceOption[] {
    return this.bridge.supportsMeetingAudio()
      ? [
          { id: 'mic_default', label: 'Microphone', kind: 'mic' },
          { id: 'meeting_tab', label: 'Online meeting', kind: 'meeting' },
        ]
      : [{ id: 'mic_default', label: 'Microphone', kind: 'mic' }];
  }

  private buildVaultProjection(s: BridgeState): VaultProjection {
    const capabilities: HostCapabilities = {
      cloudSync: false,
      byokMode: true,
      assistantAvailable: this.bridge.supportsLectureQa() || this.bridge.canRefineNotes(),
    };
    const vaultStatus = s.settings.vaultStatus ?? 'ok';
    const hasApiKey =
      vaultStatus !== 'corrupted' &&
      (s.settings.hasApiKey === true || s.settings.apiKey.trim().length > 0);
    const hasCfAccess =
      vaultStatus !== 'corrupted' &&
      (s.settings.hasCfAccess === true || s.settings.cfAccessClientSecret.trim().length > 0);
    return {
      theme: s.theme,
      endpoint: {
        baseUrl: s.settings.baseUrl,
        liveModel: s.settings.liveModel,
        consolidatorModel: s.settings.consolidatorModel,
        cfAccessClientId: s.settings.cfAccessClientId,
      },
      hasApiKey,
      hasCfAccess,
      vaultStatus,
      preferences: { ...this.preferences },
      capabilities,
    };
  }

  private buildCaptureProjection(s: BridgeState): CaptureProjection {
    return {
      lectureId: s.audioStatus.lectureId,
      captureState: s.audioStatus.captureState,
      activeSourceId: s.captureMode === 'meeting' ? 'meeting_tab' : 'mic_default',
      captureSources: this.buildCaptureSources(),
      pendingChunks: s.audioStatus.pendingChunks,
      isSilenced: s.audioStatus.isSilenced,
      permissions: { ...s.permissions },
      lastAbnormalTermination: null,
    };
  }

  private buildPlaybackProjection(s: BridgeState): PlaybackProjection {
    return {
      lectureId: s.playback.lectureId,
      durationMs: s.playback.durationMs,
      isPlaying: s.playback.isPlaying,
      speed: s.playback.speed,
      available: Boolean(s.playback.lectureId || s.activeLectureId),
    };
  }

  private syncFromBridgeState(next: BridgeState, forceReset = false): void {
    if (this.disposed) return;
    const prev = this.prevState;
    this.prevState = next;

    if (next.settings.preferences && next.settings.preferences !== prev?.settings.preferences) {
      this.preferences = normalizeStudioPreferences(next.settings.preferences, this.preferences);
    }

    const vaultChanged =
      forceReset ||
      !prev ||
      prev.theme !== next.theme ||
      prev.settings !== next.settings;
    if (vaultChanged) {
      this.generations.vault += 1;
      this.emit({
        frame: 'state_patch',
        kind: 'reset',
        generation: this.generations.vault,
        domain: 'vault',
        patch: this.buildVaultProjection(next),
      });
    }

    const captureColdChanged =
      forceReset ||
      !prev ||
      prev.audioStatus.lectureId !== next.audioStatus.lectureId ||
      prev.audioStatus.captureState !== next.audioStatus.captureState ||
      prev.audioStatus.pendingChunks !== next.audioStatus.pendingChunks ||
      prev.audioStatus.isSilenced !== next.audioStatus.isSilenced ||
      prev.permissions !== next.permissions ||
      prev.captureMode !== next.captureMode;
    if (captureColdChanged) {
      this.generations.capture += 1;
      this.emit({
        frame: 'state_patch',
        kind: 'reset',
        generation: this.generations.capture,
        domain: 'capture',
        patch: this.buildCaptureProjection(next),
      });
    }
    if (forceReset || !prev || prev.audioStatus !== next.audioStatus) {
      this.emit({
        frame: 'telemetry',
        kind: 'capture',
        payload: {
          lectureId: next.audioStatus.lectureId,
          captureState: next.audioStatus.captureState,
          elapsedMs: next.audioStatus.elapsedMs,
          rmsDb: next.audioStatus.rmsDb,
          pendingChunks: next.audioStatus.pendingChunks,
          isSilenced: next.audioStatus.isSilenced,
        },
      });
    }

    const playbackColdChanged =
      forceReset ||
      !prev ||
      prev.playback.lectureId !== next.playback.lectureId ||
      prev.playback.durationMs !== next.playback.durationMs ||
      prev.playback.isPlaying !== next.playback.isPlaying ||
      prev.playback.speed !== next.playback.speed;
    if (playbackColdChanged) {
      this.generations.playback += 1;
      this.emit({
        frame: 'state_patch',
        kind: 'reset',
        generation: this.generations.playback,
        domain: 'playback',
        patch: this.buildPlaybackProjection(next),
      });
    }
    if (forceReset || !prev || prev.playback !== next.playback) {
      this.emit({
        frame: 'telemetry',
        kind: 'playback',
        payload: {
          lectureId: next.playback.lectureId,
          positionMs: next.playback.positionMs,
          durationMs: next.playback.durationMs,
          isPlaying: next.playback.isPlaying,
          speed: next.playback.speed,
        },
      });
    }

    if (
      prev &&
      (prev.liveTranscript !== next.liveTranscript ||
        prev.liveTranscriptLectureId !== next.liveTranscriptLectureId)
    ) {
      this.emit({
        frame: 'telemetry',
        kind: 'caption',
        payload: {
          lectureId: next.liveTranscriptLectureId,
          text: next.liveTranscript,
          timestampMs: next.audioStatus.elapsedMs,
          source: 'live_audio',
        },
      });
    }

    const hydratedChanged =
      forceReset ||
      !prev ||
      prev.hydrateGeneration !== next.hydrateGeneration ||
      prev.courses !== next.courses ||
      prev.activeCourseId !== next.activeCourseId ||
      prev.lectures !== next.lectures ||
      prev.activeLectureId !== next.activeLectureId;
    if (hydratedChanged && next.hydrated) {
      this.generations.notebook += 1;
      this.emit({
        frame: 'state_patch',
        kind: 'reset',
        generation: this.generations.notebook,
        domain: 'notebook',
        revision: next.revision,
        patch: {
          courses: next.courses,
          activeCourseId: next.activeCourseId,
          lectures: next.lectures,
          activeLectureId: next.activeLectureId,
          blocks: next.blocks,
          revision: next.revision,
          qaTurns: next.qaTurns,
          refinement: {
            ...next.refinementStatus,
            progress: normalizeLegacyRefinementProgress(next.refinementStatus.progress),
          },
          searchQuery: next.searchQuery,
          searchHits: next.searchHits,
        },
      });
    } else if (
      prev &&
      (prev.qaTurns !== next.qaTurns ||
        prev.refinementStatus !== next.refinementStatus ||
        prev.searchQuery !== next.searchQuery ||
        prev.searchHits !== next.searchHits)
    ) {
      this.emit({
        frame: 'state_patch',
        kind: 'delta',
        generation: this.generations.notebook,
        domain: 'notebook',
        patch: {
          qaTurns: next.qaTurns,
          refinement: {
            ...next.refinementStatus,
            progress: normalizeLegacyRefinementProgress(next.refinementStatus.progress),
          },
          searchQuery: next.searchQuery,
          searchHits: next.searchHits,
        },
      });
    }

    if (next.testConnectionResult && next.testConnectionResult !== prev?.testConnectionResult) {
      const intentId = this.lastTestIntentId ?? 'legacy_test_endpoint';
      this.lastTestIntentId = null;
      this.replyOk(intentId, next.testConnectionResult);
    }

    if (next.exportResult && next.exportResult !== prev?.exportResult) {
      const intentId = this.lastExportIntentId ?? 'legacy_export_markdown';
      this.lastExportIntentId = null;
      this.replyOk(intentId, next.exportResult);
    }
  }

  private replyOk(intentId: string, data?: unknown): void {
    this.emit(
      data !== undefined
        ? { frame: 'intent_res', intentId, ok: true, data }
        : { frame: 'intent_res', intentId, ok: true },
    );
  }

  private emit(frame: HostToWebFrame): void {
    if (this.disposed) return;
    for (const listener of this.listeners) {
      listener(frame);
    }
  }
}

export function createHostRuntimeFromLegacyBridge(bridge: NativeBridge): HostRuntime {
  return createHostRuntime(new LegacyNativeBridgeHostLink(bridge));
}
