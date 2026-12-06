import { clearSavedAnchor, readSavedAnchor, writeSavedAnchor } from './anchorStorage';
import {
  AndroidHostLink,
  HostLinkLegacyTransportAdapter,
  hasAndroidHostLink,
} from './androidHostLink';
import { BrowserMockAdapter } from './browserMockAdapter';
import { BrowserLiveAdapter } from './live-browser/browserLiveAdapter';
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

  createBlankLecture(courseId: string, title?: string): string | null {
    return this.transport.createBlankLecture?.(courseId, title) ?? null;
  }

  importAudioFile(courseId: string, file: File): Promise<string | null> {
    return this.transport.importAudioFile?.(courseId, file) ?? Promise.resolve(null);
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return this.transport.getAudioBlob?.(lectureId) ?? Promise.resolve(null);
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
