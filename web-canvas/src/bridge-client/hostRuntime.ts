import {
  createContext,
  createElement,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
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
  type PermissionKind,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
  type RunAssistantPayload,
  type StudioPreferencesPatch,
  type TelemetryKind,
  type VaultProjection,
  type WriteOnlySecrets,
} from './hostLink';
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
  getLatestTelemetry<TKind extends TelemetryKind>(kind: TKind): TelemetryPayloadForKind<TKind> | null;
  markBlockLocallyLocked(lectureId: string, blockId: string): void;
  pushNotice(notice: Omit<HostNotice, 'id' | 'createdAt'>): HostNotice;
  dismissNotice(id: string): void;
  start(anchorBlockId?: string | null): void;
  dispose(): void;
}

export interface DefaultHostRuntimeOptions extends ProjectionCoreOptions {
  intentIdGenerator?: () => string;
}

export class DefaultHostRuntime implements HostRuntime {
  private readonly link: HostLink;
  private readonly core: ProjectionCore;
  private readonly generateIntentId: () => string;
  private unsubLink: (() => void) | null = null;
  private started = false;
  private disposed = false;

  constructor(link: HostLink, options: DefaultHostRuntimeOptions = {}) {
    this.link = link;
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
    });
    this.link.start?.();
    void this.submit('notebook.ready', { anchorBlockId });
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
    if (op === 'notebook.editBlock') {
      const edit = payload as IntentPayloadForOp<'notebook.editBlock'>;
      this.core.applyOptimisticEditBlock(edit);
    }
    const pending = this.core.registerPendingIntent<TData>(intentId, options.timeoutMs);
    if (!this.disposed) {
      const frame = createIntentRequest(op, payload, intentId);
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

  getLatestTelemetry<TKind extends TelemetryKind>(kind: TKind): TelemetryPayloadForKind<TKind> | null {
    return this.core.getLatestTelemetry(kind);
  }

  markBlockLocallyLocked(lectureId: string, blockId: string): void {
    this.core.markBlockLocallyLocked(lectureId, blockId);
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
    this.link.dispose?.();
    this.core.dispose();
    this.started = false;
  }
}

export function createHostRuntime(link: HostLink, options?: DefaultHostRuntimeOptions): HostRuntime {
  return new DefaultHostRuntime(link, options);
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
  exportMarkdown(lectureId: string, mode: ExportMode): Promise<IntentReply>;
  saveAnchor(lectureId: string, blockId: string | null): Promise<IntentReply>;
  runAssistant(payload: RunAssistantPayload): Promise<IntentReply>;
  markBlockLocallyLocked(lectureId: string, blockId: string): void;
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

export function useHostRuntime(): HostRuntime {
  const runtime = useContext(HostRuntimeContext);
  if (!runtime) {
    throw new Error('useHostRuntime must be used inside a HostRuntimeProvider.');
  }
  return runtime;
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

  return useMemo<DocumentFacet>(
    () => ({
      state,
      hydrated,
      generation,
      notices,
      selectCourse: (courseId) => runtime.submit('notebook.selectCourse', { courseId }),
      saveCourse: (input) => runtime.submit('notebook.saveCourse', input),
      deleteCourse: (courseId) => runtime.submit('notebook.deleteCourse', { courseId }),
      selectLecture: (lectureId) => runtime.submit('notebook.selectLecture', { lectureId }),
      deleteLecture: (lectureId) => runtime.submit('notebook.deleteLecture', { lectureId }),
      editBlock: (input) => runtime.submit('notebook.editBlock', input),
      createBlock: (input) => runtime.submit('notebook.createBlock', input),
      deleteBlock: (lectureId, blockId) => runtime.submit('notebook.deleteBlock', { lectureId, blockId }),
      search: (query) => runtime.submit('notebook.search', { query }),
      exportMarkdown: (lectureId, mode) => runtime.submit('notebook.exportMarkdown', { lectureId, mode }),
      saveAnchor: (lectureId, blockId) => runtime.submit('notebook.saveAnchor', { lectureId, blockId }),
      runAssistant: (payload) => runtime.submit('notebook.runAssistant', payload),
      markBlockLocallyLocked: (lectureId, blockId) => runtime.markBlockLocallyLocked(lectureId, blockId),
      attachEditor: (sink) => runtime.attachEditor(sink),
      dismissNotice: (id) => runtime.dismissNotice(id),
    }),
    [runtime, state, hydrated, generation, notices],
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

  return useMemo<CaptureFacet>(
    () => ({
      state,
      generation,
      start: (input) => runtime.submit('capture.start', input),
      pause: (lectureId) => runtime.submit('capture.pause', { lectureId }),
      resume: (lectureId) => runtime.submit('capture.resume', { lectureId }),
      stop: (lectureId) => runtime.submit('capture.stop', { lectureId }),
      selectSource: (sourceId) => runtime.submit('capture.selectSource', { sourceId }),
      requestPermissions: (kind) => runtime.submit('capture.requestPermissions', { kind }),
      observeTelemetry: (listener) => runtime.observeTelemetryKind('capture', listener),
      observeCaptions: (listener) => runtime.observeTelemetryKind('caption', listener),
      getLatestTelemetry: () => runtime.getLatestTelemetry('capture'),
      getLatestCaption: () => runtime.getLatestTelemetry('caption'),
    }),
    [runtime, state, generation],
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

  return useMemo<PlaybackFacet>(
    () => ({
      state,
      generation,
      seek: (lectureId, positionMs) => runtime.submit('playback.seek', { lectureId, positionMs }),
      togglePlayPause: (lectureId) =>
        runtime.submit('playback.togglePlayPause', lectureId === undefined ? {} : { lectureId }),
      setSpeed: (speed, lectureId) =>
        runtime.submit('playback.setSpeed', lectureId === undefined ? { speed } : { lectureId, speed }),
      observeTelemetry: (listener) => runtime.observeTelemetryKind('playback', listener),
      getLatestTelemetry: () => runtime.getLatestTelemetry('playback'),
    }),
    [runtime, state, generation],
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

  return useMemo<VaultFacet>(
    () => ({
      state,
      generation,
      setTheme: (theme) => runtime.submit('vault.setTheme', { theme }),
      updatePreferences: (patch) => runtime.submit('vault.updatePreferences', patch),
      updateEndpoint: (config, writeOnlySecrets) =>
        runtime.submit(
          'vault.updateEndpoint',
          writeOnlySecrets !== undefined ? { config, writeOnlySecrets } : { config },
        ),
      testEndpoint: (overrides) =>
        runtime.submit<'vault.testEndpoint', EndpointHealthResult>('vault.testEndpoint', overrides ?? {}),
      reset: () => runtime.submit('vault.reset', {}),
    }),
    [runtime, state, generation],
  );
}
