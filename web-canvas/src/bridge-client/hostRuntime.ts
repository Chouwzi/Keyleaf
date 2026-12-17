import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  EMPTY_AUDIO_RECOVERY_SNAPSHOT,
  type AudioRecoveryBridge,
  type AudioRecoverySnapshot,
} from '../shared/audioRecoveryTypes';
import type { CourseFileImporter, LectureFileImporter } from '../shared/fileSummary';
import type { VisualNoteWriter } from '../shared/lectureVisuals';
import type { SmartCaptureStatusSnapshot } from '../shared/screenCapturePayload';
import type { AiChatBridge } from './aiChatTypes';
import type { AiServiceMode, ProbePersonalModelsResult } from './aiServiceConfig';
import type { CourseQaBridge } from './courseQaTypes';
import {
  createEmptyLectureHistoryState,
  type DocumentHistoryBridge,
  type HistoryStepResult,
  type LectureHistoryState,
} from './documentHistoryTypes';
import type { CloudSyncStatusSnapshot } from './pwa/cloudSyncCoordinator';
import type { StudioArtifactsBridge } from './studioArtifactBridge';
import { AndroidHostLink, hasAndroidHostLink } from './androidHostLink';
import { BrowserLiveHostLink } from './browserLiveHostLink';
import { TauriHostLink, hasTauriHostLink } from './tauriHostLink';
import { WebKitHostLink, hasWebKitHostLink } from './webkitHostLink';
import {
  createIntentRequest,
  type AppTheme,
  type BlockType,
  type CalloutKind,
  type CaptionTelemetryPayload,
  type CaptureProjection,
  type CaptureTelemetryPayload,
  type DocumentProjection,
  type EndpointConfigPatch,
  type EndpointHealthResult,
  type ExportMode,
  type HostCapabilities,
  type HostDomain,
  type HostLink,
  type IntentOp,
  type IntentPayloadForOp,
  type IntentReply,
  type LectureStyleState,
  type NoteSummaryStyle,
  type PermissionKind,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
  type RunAssistantPayload,
  type SecretPersistenceBridge,
  type StudioPreferencesPatch,
  type SwitchLectureStyleResult,
  type TelemetryKind,
  type VaultProjection,
  type WriteOnlySecrets,
} from './hostLink';
import { InMemoryHostLink } from './inMemoryHostLink';
import type { TaskSearchResults } from './types';
import {
  ProjectionCore,
  type EditorAttachmentHandle,
  type EditorProjectionSink,
  type HostNotice,
  type ProjectionCoreOptions,
  type ProjectionSnapshot,
  type TelemetryListener,
  type TelemetryPayloadForKind,
} from './projectionCore';

export interface SubmitOptions {
  intentId?: string;
  timeoutMs?: number;
}

export interface HostRuntime {
  readonly importLectureFile?: LectureFileImporter;
  readonly importCourseFile?: CourseFileImporter;
  readonly canImportAudioFile: boolean;
  /**
   * Whether an assistant turn can also write note blocks. The browser host
   * applies the model's ops itself; the desktop and Android hosts only answer
   * the question, so a note-editing prompt there returns prose and no blocks.
   */
  readonly assistantEditsNotes: boolean;
  readonly addLectureVisualNote?: VisualNoteWriter;
  readonly triggerManualScreenCapture?: (lectureId?: string) => Promise<boolean>;
  readonly setSmartCapturePaused?: (paused: boolean) => void;
  readonly dismissScreenCapture?: (
    lectureId: string,
    blockId: string,
    dHash: string,
    entityId?: string,
  ) => Promise<void>;
  readonly getSmartCaptureStatus?: () => SmartCaptureStatusSnapshot;
  readonly subscribeSmartCaptureStatus?: (
    listener: (status: SmartCaptureStatusSnapshot) => void,
  ) => () => void;
  readonly probePersonalModels?: (
    overrides: { config?: EndpointConfigPatch; writeOnlySecrets?: WriteOnlySecrets },
    signal?: AbortSignal,
  ) => Promise<ProbePersonalModelsResult>;
  readonly testEndpointForMode?: (
    overrides: { config?: EndpointConfigPatch; writeOnlySecrets?: WriteOnlySecrets },
    serviceMode?: AiServiceMode,
  ) => Promise<EndpointHealthResult>;
  readonly hasCloudAuth?: () => boolean;
  readonly setCaptureStyleOverride?: (style: NoteSummaryStyle | null) => void;
  readonly getLectureStyleState?: (lectureId: string) => LectureStyleState;
  readonly switchLectureStyle?: (
    lectureId: string,
    style: NoteSummaryStyle,
    options?: { customPrompt?: string },
  ) => Promise<SwitchLectureStyleResult>;
  readonly applyLiveStyleNow?: (lectureId: string) => Promise<SwitchLectureStyleResult>;
  readonly refreshCompressedStyleFromSnapshot?: (
    lectureId: string,
  ) => Promise<SwitchLectureStyleResult>;
  readonly subscribeLectureStyleState?: (listener: () => void) => () => void;
  readonly secretPersistence?: SecretPersistenceBridge;
  readonly courseQa?: CourseQaBridge;
  readonly getCloudBaseUrl?: () => string | null;
  readonly setCloudBaseUrl?: (nextUrl: string | null) => void;
  readonly notifyCloudAuthChanged?: (
    authenticated: boolean,
    userId?: string | null,
  ) => void | Promise<void>;
  readonly triggerCloudSync?: () => Promise<void>;
  readonly getCloudSyncStatus?: () => CloudSyncStatusSnapshot;
  readonly observeCloudSyncStatus?: (listener: () => void) => () => void;
  readonly observeCloudAuthUnauthorized?: (listener: () => void) => () => void;
  readonly aiChat?: AiChatBridge;
  readonly studioArtifacts?: StudioArtifactsBridge;
  readonly audioRecovery?: AudioRecoveryBridge;
  readonly documentHistory?: DocumentHistoryBridge;
  read(): ProjectionSnapshot;
  observe(listener: () => void): () => void;
  observeDomain(domain: HostDomain, listener: () => void): () => void;
  submit<TOp extends IntentOp, TData = unknown>(
    op: TOp,
    payload: IntentPayloadForOp<TOp>,
    options?: SubmitOptions,
  ): Promise<IntentReply<TData>>;
  attachEditor(sink: EditorProjectionSink): EditorAttachmentHandle;
  observeTelemetry(listener: TelemetryListener): () => void;
  observeTelemetryKind<TKind extends TelemetryKind>(
    kind: TKind,
    listener: (payload: TelemetryPayloadForKind<TKind>) => void,
  ): () => void;
  observeIntentReply(listener: (reply: IntentReply) => void): () => void;
  getLatestTelemetry<TKind extends TelemetryKind>(kind: TKind): TelemetryPayloadForKind<TKind> | null;
  markBlockLocallyLocked(lectureId: string, blockId: string): void;
  createBlankLecture(courseId: string, title?: string): string | null;
  importAudioFile(courseId: string, file: File): Promise<string | null>;
  getAudioBlob(lectureId: string): Promise<Blob | null>;
  pushNotice(notice: Omit<HostNotice, 'id' | 'createdAt'>): HostNotice;
  dismissNotice(id: string): void;
  start(anchorBlockId?: string | null): void;
  dispose(): void;
}

export interface DefaultHostRuntimeOptions extends ProjectionCoreOptions {
  intentIdGenerator?: () => string;
}

export class DefaultHostRuntime implements HostRuntime {
  readonly importLectureFile?: HostRuntime['importLectureFile'];
  readonly importCourseFile?: HostRuntime['importCourseFile'];
  readonly assistantEditsNotes: HostRuntime['assistantEditsNotes'];
  readonly addLectureVisualNote?: HostRuntime['addLectureVisualNote'];
  readonly triggerManualScreenCapture?: HostRuntime['triggerManualScreenCapture'];
  readonly setSmartCapturePaused?: HostRuntime['setSmartCapturePaused'];
  readonly dismissScreenCapture?: HostRuntime['dismissScreenCapture'];
  readonly getSmartCaptureStatus?: HostRuntime['getSmartCaptureStatus'];
  readonly subscribeSmartCaptureStatus?: HostRuntime['subscribeSmartCaptureStatus'];
  readonly probePersonalModels?: HostRuntime['probePersonalModels'];
  readonly testEndpointForMode?: HostRuntime['testEndpointForMode'];
  readonly hasCloudAuth?: HostRuntime['hasCloudAuth'];
  readonly setCaptureStyleOverride?: HostRuntime['setCaptureStyleOverride'];
  readonly getLectureStyleState?: HostRuntime['getLectureStyleState'];
  readonly switchLectureStyle?: HostRuntime['switchLectureStyle'];
  readonly applyLiveStyleNow?: HostRuntime['applyLiveStyleNow'];
  readonly refreshCompressedStyleFromSnapshot?: HostRuntime['refreshCompressedStyleFromSnapshot'];
  readonly subscribeLectureStyleState?: HostRuntime['subscribeLectureStyleState'];
  readonly secretPersistence?: HostRuntime['secretPersistence'];
  readonly courseQa?: HostRuntime['courseQa'];
  readonly getCloudBaseUrl?: HostRuntime['getCloudBaseUrl'];
  readonly setCloudBaseUrl?: HostRuntime['setCloudBaseUrl'];
  readonly notifyCloudAuthChanged?: HostRuntime['notifyCloudAuthChanged'];
  readonly triggerCloudSync?: HostRuntime['triggerCloudSync'];
  readonly getCloudSyncStatus?: HostRuntime['getCloudSyncStatus'];
  readonly observeCloudSyncStatus?: HostRuntime['observeCloudSyncStatus'];
  readonly observeCloudAuthUnauthorized?: HostRuntime['observeCloudAuthUnauthorized'];
  readonly aiChat?: HostRuntime['aiChat'];
  readonly studioArtifacts?: HostRuntime['studioArtifacts'];
  readonly audioRecovery?: HostRuntime['audioRecovery'];
  readonly documentHistory?: HostRuntime['documentHistory'];
  private readonly link: HostLink;
  private readonly core: ProjectionCore;
  private readonly generateIntentId: () => string;
  private readonly replyListeners = new Set<(reply: IntentReply) => void>();
  private unsubLink: (() => void) | null = null;
  private started = false;
  private disposed = false;

  constructor(link: HostLink, options: DefaultHostRuntimeOptions = {}) {
    this.link = link;
    // Only the in-process hosts (browser live, in-memory demo) run the model's
    // ops against the note. Every bridged host answers the question and applies
    // no ops, so a note-editing prompt there produces prose and nothing else.
    this.assistantEditsNotes =
      link instanceof BrowserLiveHostLink || link instanceof InMemoryHostLink;
    if (link instanceof BrowserLiveHostLink) {
      this.importLectureFile = link.importLectureFile.bind(link);
      this.importCourseFile = link.importCourseFile.bind(link);
      this.addLectureVisualNote = link.addLectureVisualNote.bind(link);
      this.triggerManualScreenCapture = link.triggerManualScreenCapture.bind(link);
      this.setSmartCapturePaused = link.setSmartCapturePaused.bind(link);
      this.dismissScreenCapture = link.dismissScreenCapture.bind(link);
      this.getSmartCaptureStatus = link.getSmartCaptureStatus.bind(link);
      this.subscribeSmartCaptureStatus = link.subscribeSmartCaptureStatus.bind(link);
    }
    if (link.probePersonalModels) {
      this.probePersonalModels = link.probePersonalModels.bind(link);
    }
    if (link.testEndpointForMode) {
      this.testEndpointForMode = link.testEndpointForMode.bind(link);
    }
    if (link.hasCloudAuth) {
      this.hasCloudAuth = link.hasCloudAuth.bind(link);
    }
    if (link.setCaptureStyleOverride) {
      this.setCaptureStyleOverride = link.setCaptureStyleOverride.bind(link);
    }
    if (link.getLectureStyleState) {
      this.getLectureStyleState = link.getLectureStyleState.bind(link);
    }
    if (link.switchLectureStyle) {
      this.switchLectureStyle = link.switchLectureStyle.bind(link);
    }
    if (link.applyLiveStyleNow) {
      this.applyLiveStyleNow = link.applyLiveStyleNow.bind(link);
    }
    if (link.refreshCompressedStyleFromSnapshot) {
      this.refreshCompressedStyleFromSnapshot =
        link.refreshCompressedStyleFromSnapshot.bind(link);
    }
    if (link.subscribeLectureStyleState) {
      this.subscribeLectureStyleState = link.subscribeLectureStyleState.bind(link);
    }
    if (link.secretPersistence) {
      this.secretPersistence = link.secretPersistence;
    }
    if (link.courseQa) {
      this.courseQa = link.courseQa;
    }
    if (link.getCloudBaseUrl) {
      this.getCloudBaseUrl = link.getCloudBaseUrl.bind(link);
    }
    if (link.setCloudBaseUrl) {
      this.setCloudBaseUrl = link.setCloudBaseUrl.bind(link);
    }
    if (link.notifyCloudAuthChanged) {
      this.notifyCloudAuthChanged = link.notifyCloudAuthChanged.bind(link);
    }
    if (link.triggerCloudSync) {
      this.triggerCloudSync = link.triggerCloudSync.bind(link);
    }
    if (link.getCloudSyncStatus) {
      this.getCloudSyncStatus = link.getCloudSyncStatus.bind(link);
    }
    if (link.observeCloudSyncStatus) {
      this.observeCloudSyncStatus = link.observeCloudSyncStatus.bind(link);
    }
    if (link.observeCloudAuthUnauthorized) {
      this.observeCloudAuthUnauthorized = link.observeCloudAuthUnauthorized.bind(link);
    }
    if (link.aiChat) {
      this.aiChat = link.aiChat;
    }
    if (link.studioArtifacts) {
      this.studioArtifacts = link.studioArtifacts;
    }
    if (link.audioRecovery) {
      this.audioRecovery = link.audioRecovery;
    }
    if (link.documentHistory) {
      this.documentHistory = link.documentHistory;
    }
    this.core = new ProjectionCore(options);
    let seq = 0;
    this.generateIntentId =
      options.intentIdGenerator ?? (() => `op_${++seq}_${Date.now().toString(36)}`);
  }

  start(anchorBlockId: string | null = null): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.unsubLink = this.link.subscribe((frame) => {
      this.core.handleFrame(frame);
      if (frame.frame === 'intent_res') {
        for (const listener of this.replyListeners) {
          listener(frame);
        }
      }
    });
    void this.submit('notebook.ready', { anchorBlockId });
    this.link.start?.();
  }

  read = (): ProjectionSnapshot => this.core.read();

  observe = (listener: () => void): (() => void) => this.core.observe(listener);

  observeDomain(domain: HostDomain, listener: () => void): () => void {
    return this.core.observeDomain(domain, listener);
  }

  submit<TOp extends IntentOp, TData = unknown>(
    op: TOp,
    payload: IntentPayloadForOp<TOp>,
    options: SubmitOptions = {},
  ): Promise<IntentReply<TData>> {
    const intentId = options.intentId ?? this.generateIntentId();
    let outboundPayload = payload;
    if (op === 'notebook.editBlock') {
      const edit = payload as IntentPayloadForOp<'notebook.editBlock'>;
      this.core.applyOptimisticEditBlock(edit);
    } else if (op === 'notebook.search') {
      const searchPayload = payload as IntentPayloadForOp<'notebook.search'>;
      const shouldSend = this.core.applyOptimisticSearchQuery(searchPayload.query);
      if (!shouldSend) {
        return Promise.resolve({
          frame: 'intent_res',
          intentId,
          ok: true,
          data: { query: '', hits: [] } as TData,
        });
      }
      if (searchPayload.query.trim().length === 0 && searchPayload.query.length > 0) {
        outboundPayload = { query: '' } as IntentPayloadForOp<TOp>;
      }
    } else if (op === 'playback.togglePlayPause') {
      const togglePayload = payload as IntentPayloadForOp<'playback.togglePlayPause'>;
      if (togglePayload.lectureId === null) {
        this.core.applyOptimisticClearPlayback();
      }
    }
    const pending = this.core.registerPendingIntent<TData>(intentId, options.timeoutMs);
    if (!this.disposed) {
      const frame = createIntentRequest(op, outboundPayload, intentId);
      this.link.send(frame);
    }
    return pending;
  }

  attachEditor(sink: EditorProjectionSink): EditorAttachmentHandle {
    return this.core.attachEditor(sink);
  }

  observeTelemetry(listener: TelemetryListener): () => void {
    return this.core.observeTelemetry(listener);
  }

  observeTelemetryKind<TKind extends TelemetryKind>(
    kind: TKind,
    listener: (payload: TelemetryPayloadForKind<TKind>) => void,
  ): () => void {
    return this.core.observeTelemetryKind(kind, listener);
  }

  observeIntentReply(listener: (reply: IntentReply) => void): () => void {
    this.replyListeners.add(listener);
    return () => {
      this.replyListeners.delete(listener);
    };
  }

  getLatestTelemetry<TKind extends TelemetryKind>(kind: TKind): TelemetryPayloadForKind<TKind> | null {
    return this.core.getLatestTelemetry(kind);
  }

  markBlockLocallyLocked(lectureId: string, blockId: string): void {
    this.core.markBlockLocallyLocked(lectureId, blockId);
  }

  createBlankLecture(courseId: string, title?: string): string | null {
    return this.link.createBlankLecture?.(courseId, title) ?? null;
  }

  importAudioFile(courseId: string, file: File): Promise<string | null> {
    return this.link.importAudioFile?.(courseId, file) ?? Promise.resolve(null);
  }

  get canImportAudioFile(): boolean {
    return this.link.importAudioFile !== undefined;
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return this.link.getAudioBlob?.(lectureId) ?? Promise.resolve(null);
  }

  pushNotice(notice: Omit<HostNotice, 'id' | 'createdAt'>): HostNotice {
    return this.core.pushNotice(notice);
  }

  dismissNotice(id: string): void {
    this.core.dismissNotice(id);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubLink?.();
    this.unsubLink = null;
    this.replyListeners.clear();
    this.link.dispose?.();
    this.core.dispose();
    this.started = false;
  }
}

export function createHostRuntime(link: HostLink, options?: DefaultHostRuntimeOptions): HostRuntime {
  return new DefaultHostRuntime(link, options);
}

export function createDefaultHostLink(targetWindow?: Window): HostLink {
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) {
    return new InMemoryHostLink({ autoInstallHook: false });
  }
  if (hasAndroidHostLink(win)) {
    return new AndroidHostLink({ targetWindow: win, autoSendReady: false });
  }
  if (hasWebKitHostLink(win)) {
    return new WebKitHostLink({ targetWindow: win, autoSendReady: false });
  }
  if (hasTauriHostLink(win)) {
    return new TauriHostLink({ targetWindow: win, autoSendReady: false });
  }
  const search = win.location?.search ?? '';
  if (search.includes('live=1')) {
    return new BrowserLiveHostLink({ targetWindow: win });
  }
  const isDemoOrMock = search.includes('demo=1') || search.includes('mock=1');
  const isAutomatedBrowser = win.navigator?.webdriver === true;
  const isUnitTestDom =
    targetWindow === undefined &&
    (/HappyDOM|jsdom/i.test(win.navigator?.userAgent ?? '') ||
      (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test');
  if (isDemoOrMock || isAutomatedBrowser || isUnitTestDom) {
    return new InMemoryHostLink({ targetWindow: win });
  }
  return new BrowserLiveHostLink({ targetWindow: win });
}

export function createDefaultHostRuntime(
  targetWindow?: Window,
  options?: DefaultHostRuntimeOptions,
): HostRuntime {
  return createHostRuntime(createDefaultHostLink(targetWindow), options);
}

// ─── 4 Narrow View Facets (Editor Cannot Touch Credentials By Type) ──────────

export interface DocumentFacet {
  readonly state: DocumentProjection;
  readonly hydrated: boolean;
  readonly generation: number;
  readonly notices: readonly HostNotice[];
  selectCourse(courseId: string): Promise<IntentReply>;
  saveCourse(input: {
    id?: string | null;
    title: string;
    colorHex: string;
    glossaryHint?: string;
  }): Promise<IntentReply>;
  deleteCourse(courseId: string): Promise<IntentReply>;
  selectLecture(lectureId: string): Promise<IntentReply>;
  deleteLecture(lectureId: string): Promise<IntentReply>;
  renameLecture(lectureId: string, title: string): Promise<IntentReply>;
  editBlock(input: {
    lectureId: string;
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }): Promise<IntentReply>;
  createBlock(input: {
    lectureId: string;
    afterBlockId?: string | null;
    type: BlockType;
    contentMd: string;
    codeLang?: string | null;
    calloutKind?: CalloutKind | null;
  }): Promise<IntentReply>;
  deleteBlock(lectureId: string, blockId: string): Promise<IntentReply>;
  search(query: string): Promise<IntentReply>;
  searchTasks(): Promise<IntentReply<TaskSearchResults>>;
  exportMarkdown(lectureId: string, mode: ExportMode): Promise<IntentReply>;
  saveAnchor(lectureId: string, blockId: string | null): Promise<IntentReply>;
  runAssistant(payload: RunAssistantPayload): Promise<IntentReply>;
  markBlockLocallyLocked(lectureId: string, blockId: string): void;
  createBlankLecture(courseId: string, title?: string): string | null;
  importAudioFile(courseId: string, file: File): Promise<string | null>;
  getAudioBlob(lectureId: string): Promise<Blob | null>;
  attachEditor(sink: EditorProjectionSink): EditorAttachmentHandle;
  dismissNotice(id: string): void;
}

export interface CaptureFacet {
  readonly state: CaptureProjection;
  readonly generation: number;
  start(input: { courseId: string; title?: string | null; sourceId?: string | null }): Promise<IntentReply>;
  pause(lectureId: string): Promise<IntentReply>;
  resume(lectureId: string): Promise<IntentReply>;
  stop(lectureId: string): Promise<IntentReply>;
  selectSource(sourceId: string): Promise<IntentReply>;
  requestPermissions(kind: PermissionKind): Promise<IntentReply>;
  observeTelemetry(listener: (payload: CaptureTelemetryPayload) => void): () => void;
  observeCaptions(listener: (payload: CaptionTelemetryPayload) => void): () => void;
  getLatestTelemetry(): CaptureTelemetryPayload | null;
  getLatestCaption(): CaptionTelemetryPayload | null;
}

export interface PlaybackFacet {
  readonly state: PlaybackProjection;
  readonly generation: number;
  seek(lectureId: string, positionMs: number): Promise<IntentReply>;
  togglePlayPause(lectureId?: string | null): Promise<IntentReply>;
  setSpeed(speed: number, lectureId?: string | null): Promise<IntentReply>;
  observeTelemetry(listener: (payload: PlaybackTelemetryPayload) => void): () => void;
  getLatestTelemetry(): PlaybackTelemetryPayload | null;
}

export interface VaultFacet {
  readonly state: VaultProjection;
  readonly generation: number;
  setTheme(theme: AppTheme): Promise<IntentReply>;
  updatePreferences(patch: StudioPreferencesPatch): Promise<IntentReply>;
  updateEndpoint(config: EndpointConfigPatch, writeOnlySecrets?: WriteOnlySecrets): Promise<IntentReply>;
  testEndpoint(
    overrides?: { config?: EndpointConfigPatch; writeOnlySecrets?: WriteOnlySecrets },
  ): Promise<IntentReply<EndpointHealthResult>>;
  reset(): Promise<IntentReply>;
}

// ─── React Context & Isolated useSyncExternalStore Facet Hooks ───────────────

const HostRuntimeContext = createContext<HostRuntime | null>(null);

export interface HostRuntimeProviderProps {
  runtime: HostRuntime;
  children?: ReactNode;
}

export function HostRuntimeProvider({ runtime, children }: HostRuntimeProviderProps) {
  return createElement(HostRuntimeContext.Provider, { value: runtime }, children);
}

export function useOptionalHostRuntime(): HostRuntime | null {
  return useContext(HostRuntimeContext);
}

export function useHostRuntime(): HostRuntime {
  const runtime = useContext(HostRuntimeContext);
  if (!runtime) {
    throw new Error('useHostRuntime must be used inside a HostRuntimeProvider.');
  }
  return runtime;
}

export function useCaptureTelemetry(): CaptureTelemetryPayload | null {
  const runtime = useHostRuntime();
  const [telemetry, setTelemetry] = useState<CaptureTelemetryPayload | null>(() =>
    runtime.getLatestTelemetry('capture'),
  );
  useEffect(() => {
    setTelemetry(runtime.getLatestTelemetry('capture'));
    return runtime.observeTelemetryKind('capture', (payload) => {
      setTelemetry(payload);
    });
  }, [runtime]);
  return telemetry;
}

export function usePlaybackTelemetry(): PlaybackTelemetryPayload | null {
  const runtime = useHostRuntime();
  const [telemetry, setTelemetry] = useState<PlaybackTelemetryPayload | null>(() =>
    runtime.getLatestTelemetry('playback'),
  );
  useEffect(() => {
    setTelemetry(runtime.getLatestTelemetry('playback'));
    return runtime.observeTelemetryKind('playback', (payload) => {
      setTelemetry(payload);
    });
  }, [runtime]);
  return telemetry;
}

export function useCaptionTelemetry(lectureId: string | null): CaptionTelemetryPayload | null {
  const runtime = useHostRuntime();
  const [caption, setCaption] = useState<CaptionTelemetryPayload | null>(() => {
    const latest = runtime.getLatestTelemetry('caption');
    if (!latest) return null;
    if (lectureId && latest.lectureId && latest.lectureId !== lectureId) return null;
    return latest;
  });

  useEffect(() => {
    const latest = runtime.getLatestTelemetry('caption');
    if (latest && (!lectureId || !latest.lectureId || latest.lectureId === lectureId)) {
      setCaption(latest);
    } else {
      setCaption(null);
    }
    return runtime.observeTelemetryKind('caption', (payload) => {
      if (lectureId && payload.lectureId && payload.lectureId !== lectureId) return;
      setCaption(payload);
    });
  }, [runtime, lectureId]);

  return caption;
}

export function useHostCapabilities(): HostCapabilities {
  const runtime = useHostRuntime();
  return useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('vault', onStoreChange),
    () => runtime.read().vault.capabilities,
  );
}

export function useDocumentFacet(): DocumentFacet {
  const runtime = useHostRuntime();
  const state = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('notebook', onStoreChange),
    () => runtime.read().document,
  );
  const hydrated = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('notebook', onStoreChange),
    () => runtime.read().hydrated,
  );
  const generation = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('notebook', onStoreChange),
    () => runtime.read().generations.notebook,
  );
  const notices = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('notebook', onStoreChange),
    () => runtime.read().notices,
  );

  const methods = useMemo(
    () => ({
      selectCourse: (courseId: string) => runtime.submit('notebook.selectCourse', { courseId }),
      saveCourse: (input: {
        id?: string | null;
        title: string;
        colorHex: string;
        glossaryHint?: string;
      }) => runtime.submit('notebook.saveCourse', input),
      deleteCourse: (courseId: string) => runtime.submit('notebook.deleteCourse', { courseId }),
      selectLecture: (lectureId: string) => runtime.submit('notebook.selectLecture', { lectureId }),
      deleteLecture: (lectureId: string) => runtime.submit('notebook.deleteLecture', { lectureId }),
      renameLecture: (lectureId: string, title: string) =>
        runtime.submit('notebook.renameLecture', { lectureId, title }),
      editBlock: (input: {
        lectureId: string;
        blockId: string;
        type?: BlockType | null;
        contentMd: string;
        codeLang?: string | null;
      }) => runtime.submit('notebook.editBlock', input),
      createBlock: (input: {
        lectureId: string;
        afterBlockId?: string | null;
        type: BlockType;
        contentMd: string;
        codeLang?: string | null;
        calloutKind?: CalloutKind | null;
      }) => runtime.submit('notebook.createBlock', input),
      deleteBlock: (lectureId: string, blockId: string) =>
        runtime.submit('notebook.deleteBlock', { lectureId, blockId }),
      search: (query: string) => runtime.submit('notebook.search', { query }),
      searchTasks: () => runtime.submit<'notebook.searchTasks', TaskSearchResults>('notebook.searchTasks', {}),
      exportMarkdown: (lectureId: string, mode: ExportMode) =>
        runtime.submit('notebook.exportMarkdown', { lectureId, mode }),
      saveAnchor: (lectureId: string, blockId: string | null) =>
        runtime.submit('notebook.saveAnchor', { lectureId, blockId }),
      runAssistant: (payload: RunAssistantPayload) => {
        if (payload.action === 'polish' || payload.action === 'rebuild') {
          return runtime.submit('notebook.runAssistant', payload, { timeoutMs: 180_000 });
        }
        if (payload.action === 'ask') {
          return runtime.submit('notebook.runAssistant', payload, { timeoutMs: 95_000 });
        }
        return runtime.submit('notebook.runAssistant', payload);
      },
      markBlockLocallyLocked: (lectureId: string, blockId: string) =>
        runtime.markBlockLocallyLocked(lectureId, blockId),
      createBlankLecture: (courseId: string, title?: string) =>
        runtime.createBlankLecture(courseId, title),
      importAudioFile: (courseId: string, file: File) => runtime.importAudioFile(courseId, file),
      getAudioBlob: (lectureId: string) => runtime.getAudioBlob(lectureId),
      attachEditor: (sink: EditorProjectionSink) => runtime.attachEditor(sink),
      dismissNotice: (id: string) => runtime.dismissNotice(id),
    }),
    [runtime],
  );

  return useMemo<DocumentFacet>(
    () => ({
      state,
      hydrated,
      generation,
      notices,
      ...methods,
    }),
    [state, hydrated, generation, notices, methods],
  );
}

export function useCaptureFacet(): CaptureFacet {
  const runtime = useHostRuntime();
  const state = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('capture', onStoreChange),
    () => runtime.read().capture,
  );
  const generation = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('capture', onStoreChange),
    () => runtime.read().generations.capture,
  );

  const methods = useMemo(
    () => ({
      start: (input: { courseId: string; title?: string | null; sourceId?: string | null }) => {
        const captureSnap = runtime.read().capture;
        const resolvedSourceId = input.sourceId ?? captureSnap.activeSourceId;
        const sourceKind = captureSnap.captureSources.find((s) => s.id === resolvedSourceId)?.kind;
        return runtime.submit(
          'capture.start',
          input,
          sourceKind === 'meeting' ? { timeoutMs: 0 } : undefined,
        );
      },
      pause: (lectureId: string) => runtime.submit('capture.pause', { lectureId }),
      resume: (lectureId: string) => {
        const captureSnap = runtime.read().capture;
        const sourceKind = captureSnap.captureSources.find(
          (s) => s.id === captureSnap.activeSourceId,
        )?.kind;
        return runtime.submit(
          'capture.resume',
          { lectureId },
          captureSnap.captureState === 'IDLE' && sourceKind === 'meeting'
            ? { timeoutMs: 0 }
            : undefined,
        );
      },
      stop: (lectureId: string) => runtime.submit('capture.stop', { lectureId }),
      selectSource: (sourceId: string) => runtime.submit('capture.selectSource', { sourceId }),
      requestPermissions: (kind: PermissionKind) =>
        runtime.submit('capture.requestPermissions', { kind }),
      observeTelemetry: (listener: (payload: CaptureTelemetryPayload) => void) =>
        runtime.observeTelemetryKind('capture', listener),
      observeCaptions: (listener: (payload: CaptionTelemetryPayload) => void) =>
        runtime.observeTelemetryKind('caption', listener),
      getLatestTelemetry: () => runtime.getLatestTelemetry('capture'),
      getLatestCaption: () => runtime.getLatestTelemetry('caption'),
    }),
    [runtime],
  );

  return useMemo<CaptureFacet>(
    () => ({
      state,
      generation,
      ...methods,
    }),
    [state, generation, methods],
  );
}

export function usePlaybackFacet(): PlaybackFacet {
  const runtime = useHostRuntime();
  const state = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('playback', onStoreChange),
    () => runtime.read().playback,
  );
  const generation = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('playback', onStoreChange),
    () => runtime.read().generations.playback,
  );

  const methods = useMemo(
    () => ({
      seek: (lectureId: string, positionMs: number) =>
        runtime.submit('playback.seek', { lectureId, positionMs }),
      togglePlayPause: (lectureId?: string | null) =>
        runtime.submit('playback.togglePlayPause', lectureId === undefined ? {} : { lectureId }),
      setSpeed: (speed: number, lectureId?: string | null) =>
        runtime.submit('playback.setSpeed', lectureId === undefined ? { speed } : { lectureId, speed }),
      observeTelemetry: (listener: (payload: PlaybackTelemetryPayload) => void) =>
        runtime.observeTelemetryKind('playback', listener),
      getLatestTelemetry: () => runtime.getLatestTelemetry('playback'),
    }),
    [runtime],
  );

  return useMemo<PlaybackFacet>(
    () => ({
      state,
      generation,
      ...methods,
    }),
    [state, generation, methods],
  );
}

export function useVaultFacet(): VaultFacet {
  const runtime = useHostRuntime();
  const state = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('vault', onStoreChange),
    () => runtime.read().vault,
  );
  const generation = useSyncExternalStore(
    (onStoreChange) => runtime.observeDomain('vault', onStoreChange),
    () => runtime.read().generations.vault,
  );

  const methods = useMemo(
    () => ({
      setTheme: (theme: AppTheme) => runtime.submit('vault.setTheme', { theme }),
      updatePreferences: (patch: StudioPreferencesPatch) =>
        runtime.submit('vault.updatePreferences', patch),
      updateEndpoint: (config: EndpointConfigPatch, writeOnlySecrets?: WriteOnlySecrets) =>
        runtime.submit(
          'vault.updateEndpoint',
          writeOnlySecrets !== undefined ? { config, writeOnlySecrets } : { config },
        ),
      testEndpoint: (overrides?: {
        config?: EndpointConfigPatch;
        writeOnlySecrets?: WriteOnlySecrets;
      }) =>
        runtime.submit<'vault.testEndpoint', EndpointHealthResult>('vault.testEndpoint', overrides ?? {}),
      reset: () => runtime.submit('vault.reset', {}),
    }),
    [runtime],
  );

  return useMemo<VaultFacet>(
    () => ({
      state,
      generation,
      ...methods,
    }),
    [state, generation, methods],
  );
}

const NOOP_UNSUBSCRIBE = () => () => {};
const EMPTY_RECOVERY_SNAPSHOT_GETTER = () => EMPTY_AUDIO_RECOVERY_SNAPSHOT;

export interface AudioRecoveryFacet {
  readonly snapshot: AudioRecoverySnapshot;
  readonly supported: boolean;
  getPendingCount: (lectureId?: string | null) => number;
  retryClip: (lectureId: string, blockId: string) => Promise<boolean>;
  retryLectureClips: (lectureId: string) => Promise<void>;
  pauseBatch: () => void;
  dismissClip: (lectureId: string, blockId: string) => Promise<boolean>;
}

export function useAudioRecovery(): AudioRecoveryFacet {
  const runtime = useHostRuntime();
  const bridge = runtime.audioRecovery;

  const subscribe = useMemo(
    () => (bridge ? (listener: () => void) => bridge.observe(listener) : NOOP_UNSUBSCRIBE),
    [bridge],
  );
  const getSnapshot = useMemo(
    () => (bridge ? () => bridge.getSnapshot() : EMPTY_RECOVERY_SNAPSHOT_GETTER),
    [bridge],
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, EMPTY_RECOVERY_SNAPSHOT_GETTER);

  return useMemo<AudioRecoveryFacet>(
    () => ({
      snapshot,
      supported: Boolean(bridge),
      getPendingCount: (lectureId?: string | null) =>
        bridge ? bridge.getPendingRecoveryCount(lectureId) : 0,
      retryClip: (lectureId: string, blockId: string) =>
        bridge ? bridge.retryClip(lectureId, blockId) : Promise.resolve(false),
      retryLectureClips: (lectureId: string) =>
        bridge ? bridge.retryLectureClips(lectureId) : Promise.resolve(),
      pauseBatch: () => {
        bridge?.pauseBatch();
      },
      dismissClip: (lectureId: string, blockId: string) =>
        bridge ? bridge.dismissClip(lectureId, blockId) : Promise.resolve(false),
    }),
    [snapshot, bridge],
  );
}

export interface DocumentHistoryFacet {
  readonly state: LectureHistoryState;
  readonly supported: boolean;
  undo: () => Promise<HistoryStepResult>;
  redo: () => Promise<HistoryStepResult>;
}

const EMPTY_HISTORY_BY_ID = new Map<string, LectureHistoryState>();

function getStableEmptyHistory(lectureId: string): LectureHistoryState {
  const key = lectureId || '__none__';
  let cached = EMPTY_HISTORY_BY_ID.get(key);
  if (!cached) {
    cached = createEmptyLectureHistoryState(lectureId);
    if (EMPTY_HISTORY_BY_ID.size > 64) EMPTY_HISTORY_BY_ID.clear();
    EMPTY_HISTORY_BY_ID.set(key, cached);
  }
  return cached;
}

export function useDocumentHistory(lectureId: string | null): DocumentHistoryFacet {
  const runtime = useHostRuntime();
  const bridge = runtime.documentHistory;
  const targetId = lectureId ?? '';
  const cachedRef = useRef<LectureHistoryState | null>(null);

  const subscribe = useMemo(
    () => (bridge ? (listener: () => void) => bridge.subscribe(listener) : NOOP_UNSUBSCRIBE),
    [bridge],
  );
  const getSnapshot = useMemo(() => {
    if (!bridge || !targetId) {
      return () => getStableEmptyHistory(targetId);
    }
    return () => {
      const next = bridge.getState(targetId);
      const prev = cachedRef.current;
      if (
        prev &&
        prev.lectureId === next.lectureId &&
        prev.canUndo === next.canUndo &&
        prev.canRedo === next.canRedo &&
        prev.undoCount === next.undoCount &&
        prev.redoCount === next.redoCount &&
        prev.lastUndoLabel === next.lastUndoLabel &&
        prev.lastRedoLabel === next.lastRedoLabel
      ) {
        return prev;
      }
      cachedRef.current = next;
      return next;
    };
  }, [bridge, targetId]);

  const state = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => getStableEmptyHistory(targetId),
  );

  return useMemo<DocumentHistoryFacet>(
    () => ({
      state,
      supported: Boolean(bridge),
      undo: () =>
        bridge && targetId ? bridge.undo(targetId) : Promise.resolve({ ok: false }),
      redo: () =>
        bridge && targetId ? bridge.redo(targetId) : Promise.resolve({ ok: false }),
    }),
    [bridge, state, targetId],
  );
}
