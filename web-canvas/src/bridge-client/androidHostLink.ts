import {
  createIntentRequest,
  parseHostToWebFrame,
  type EndpointConfigPatch,
  type EndpointHealthResult,
  type HostCaptureState,
  type HostLink,
  type HostToWebFrame,
  type IntentOp,
  type IntentRequest,
  type VaultProjection,
  type WriteOnlySecrets,
} from './hostLink';
import { ProjectionCore } from './projectionCore';
import type { TransportPort } from './transport';
import type {
  AppSettings,
  CaptureState,
  ExportMode,
  ExportResultPayload,
  KotlinToWebMessage,
  SearchHit,
  WebToKotlinMessage,
} from './types';

export const ANDROID_HOST_LINK_GLOBAL = '__voiceNoteHostLink';
const MAX_PENDING_OUTBOUND = 256;

export interface AndroidWebMessageObject {
  postMessage(message: string): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export interface AndroidHostLinkOptions {
  targetWindow?: Window;
  autoSendReady?: boolean;
  initialAnchorBlockId?: string | null;
}

export function getAndroidWebMessageObject(targetWindow?: Window): AndroidWebMessageObject | null {
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return null;
  const candidate = (win as unknown as Record<string, unknown>)[ANDROID_HOST_LINK_GLOBAL];
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof (candidate as AndroidWebMessageObject).postMessage === 'function' &&
    typeof (candidate as AndroidWebMessageObject).addEventListener === 'function' &&
    typeof (candidate as AndroidWebMessageObject).removeEventListener === 'function'
  ) {
    return candidate as AndroidWebMessageObject;
  }
  return null;
}

export function hasAndroidHostLink(targetWindow?: Window): boolean {
  return getAndroidWebMessageObject(targetWindow) !== null;
}

export class AndroidHostLink implements HostLink {
  private readonly win: Window | undefined;
  private readonly autoSendReady: boolean;
  private readonly initialAnchorBlockId: string | null;
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly pendingOutbound: string[] = [];
  private attachedTarget: AndroidWebMessageObject | null = null;
  private started = false;
  private disposed = false;
  private readySeq = 0;

  constructor(options: AndroidHostLinkOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.autoSendReady = options.autoSendReady ?? true;
    this.initialAnchorBlockId = options.initialAnchorBlockId ?? null;
  }

  start(): void {
    if (this.started && !this.disposed) return;
    this.disposed = false;
    this.started = true;
    const hostObject = getAndroidWebMessageObject(this.win);
    if (hostObject) {
      if (this.attachedTarget && this.attachedTarget !== hostObject) {
        this.attachedTarget.removeEventListener('message', this.handleHostMessage);
      }
      this.attachedTarget = hostObject;
      hostObject.addEventListener('message', this.handleHostMessage);
      const flushedReady = this.pendingOutbound.some((raw) => this.isNotebookReadyPayload(raw));
      this.flushPendingOutbound(hostObject);
      if (this.autoSendReady && !flushedReady) {
        const readyFrame = createIntentRequest(
          'notebook.ready',
          { anchorBlockId: this.initialAnchorBlockId },
          `android_ready_${++this.readySeq}`,
        );
        hostObject.postMessage(JSON.stringify(readyFrame));
      }
    }
  }

  send(frame: IntentRequest): void {
    if (this.disposed) return;
    const serialized = JSON.stringify(frame);
    const hostObject = this.attachedTarget ?? getAndroidWebMessageObject(this.win);
    if (hostObject && this.started) {
      if (this.attachedTarget !== hostObject) {
        this.attachedTarget = hostObject;
        hostObject.addEventListener('message', this.handleHostMessage);
      }
      this.flushPendingOutbound(hostObject);
      hostObject.postMessage(serialized);
      return;
    }
    if (this.pendingOutbound.length >= MAX_PENDING_OUTBOUND) {
      this.pendingOutbound.shift();
    }
    this.pendingOutbound.push(serialized);
  }

  subscribe(listener: (frame: HostToWebFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    if (this.attachedTarget) {
      this.attachedTarget.removeEventListener('message', this.handleHostMessage);
      this.attachedTarget = null;
    }
    this.pendingOutbound.length = 0;
    this.listeners.clear();
  }

  private isNotebookReadyPayload(raw: string): boolean {
    try {
      const parsed = JSON.parse(raw) as { frame?: unknown; op?: unknown };
      return parsed.frame === 'intent_req' && parsed.op === 'notebook.ready';
    } catch {
      return false;
    }
  }

  private flushPendingOutbound(hostObject: AndroidWebMessageObject): void {
    while (this.pendingOutbound.length > 0) {
      const next = this.pendingOutbound.shift();
      if (next !== undefined) {
        hostObject.postMessage(next);
      }
    }
  }

  private readonly handleHostMessage = (event: MessageEvent): void => {
    if (this.disposed) return;
    const parsed = parseHostToWebFrame(event.data);
    if (!parsed) return;
    for (const listener of this.listeners) {
      listener(parsed);
    }
  };
}

function toLegacyCaptureState(state: HostCaptureState): CaptureState {
  return state === 'FINALIZING' ? 'IDLE' : state;
}

function toLegacyRedactedSettings(vault: VaultProjection): AppSettings {
  return {
    baseUrl: vault.endpoint.baseUrl,
    apiKey: '',
    liveModel: vault.endpoint.liveModel,
    consolidatorModel: vault.endpoint.consolidatorModel,
    cfAccessClientId: vault.endpoint.cfAccessClientId,
    cfAccessClientSecret: '',
    theme: vault.theme,
    hasApiKey: vault.hasApiKey,
    hasCfAccess: vault.hasCfAccess,
    vaultStatus: vault.vaultStatus,
    preferences: vault.preferences,
  };
}

function buildWriteOnlySecrets(settings: AppSettings): WriteOnlySecrets | undefined {
  const out: WriteOnlySecrets = {};
  let hasField = false;
  if (settings.apiKey.trim().length > 0) {
    out.apiKey = settings.apiKey;
    hasField = true;
  } else if (settings.clearApiKey === true) {
    out.apiKey = null;
    hasField = true;
  }
  if (settings.cfAccessClientSecret.trim().length > 0) {
    out.cfAccessClientSecret = settings.cfAccessClientSecret;
    hasField = true;
  } else if (settings.clearCfAccessSecret === true) {
    out.cfAccessClientSecret = null;
    hasField = true;
  }
  return hasField ? out : undefined;
}

function buildEndpointConfigPatch(settings: AppSettings): EndpointConfigPatch {
  return {
    baseUrl: settings.baseUrl,
    liveModel: settings.liveModel,
    consolidatorModel: settings.consolidatorModel,
    cfAccessClientId: settings.cfAccessClientId,
  };
}

interface PendingLegacyIntent {
  op: IntentOp;
  exportMode?: ExportMode;
  searchQuery?: string;
}

/**
 * Lockstep adapter translating 4-frame HostLink <-> legacy TransportPort so existing
 * WorkspaceShell / NativeBridge work end-to-end on Android until PR 1A.3c-2 cuts UI to facets.
 */
export class HostLinkLegacyTransportAdapter implements TransportPort {
  private readonly link: HostLink;
  private core: ProjectionCore = new ProjectionCore();
  private readonly listeners = new Set<(message: KotlinToWebMessage) => void>();
  private readonly pendingIntents = new Map<string, PendingLegacyIntent>();
  private unsubLink: (() => void) | null = null;
  private intentSeq = 0;

  constructor(link: HostLink) {
    this.link = link;
  }

  start(): void {
    if (!this.unsubLink) {
      this.unsubLink = this.link.subscribe(this.handleHostFrame);
    }
    this.link.start?.();
  }

  dispose(): void {
    this.unsubLink?.();
    this.unsubLink = null;
    this.link.dispose?.();
    this.core.dispose();
    this.core = new ProjectionCore();
    this.pendingIntents.clear();
    this.listeners.clear();
  }

  subscribe(listener: (message: KotlinToWebMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  send(message: WebToKotlinMessage): void {
    const reqId = message.requestId ?? `legacy_${++this.intentSeq}`;
    switch (message.type) {
      case 'Ready':
        this.sendIntent('notebook.ready', { anchorBlockId: message.payload.anchorBlockId ?? null }, reqId);
        break;
      case 'SelectCourse':
        this.sendIntent('notebook.selectCourse', { courseId: message.payload.courseId }, reqId);
        break;
      case 'SaveCourse':
        this.sendIntent(
          'notebook.saveCourse',
          {
            id: message.payload.id ?? null,
            title: message.payload.title,
            colorHex: message.payload.colorHex,
            ...(message.payload.glossaryHint !== undefined
              ? { glossaryHint: message.payload.glossaryHint }
              : {}),
          },
          reqId,
        );
        break;
      case 'DeleteCourse':
        this.sendIntent('notebook.deleteCourse', { courseId: message.payload.courseId }, reqId);
        break;
      case 'SelectLecture':
        this.sendIntent('notebook.selectLecture', { lectureId: message.payload.lectureId }, reqId);
        break;
      case 'DeleteLecture':
        this.sendIntent('notebook.deleteLecture', { lectureId: message.payload.lectureId }, reqId);
        break;
      case 'StartLecture':
        this.sendIntent(
          'capture.start',
          {
            courseId: message.payload.courseId,
            title: message.payload.title ?? null,
          },
          reqId,
        );
        break;
      case 'PauseLecture':
        this.sendIntent('capture.pause', { lectureId: message.payload.lectureId }, reqId);
        break;
      case 'ResumeLecture':
        this.sendIntent('capture.resume', { lectureId: message.payload.lectureId }, reqId);
        break;
      case 'StopLecture':
        this.sendIntent('capture.stop', { lectureId: message.payload.lectureId }, reqId);
        break;
      case 'UserEditBlock':
        this.core.applyOptimisticEditBlock(message.payload);
        this.sendIntent(
          'notebook.editBlock',
          {
            lectureId: message.payload.lectureId,
            blockId: message.payload.blockId,
            type: message.payload.type ?? null,
            contentMd: message.payload.contentMd,
            ...(message.payload.codeLang !== undefined ? { codeLang: message.payload.codeLang } : {}),
          },
          reqId,
        );
        break;
      case 'UserCreateBlock':
        this.sendIntent(
          'notebook.createBlock',
          {
            lectureId: message.payload.lectureId,
            afterBlockId: message.payload.afterBlockId ?? null,
            type: message.payload.type,
            contentMd: message.payload.contentMd,
            codeLang: message.payload.codeLang ?? null,
            calloutKind: message.payload.calloutKind ?? null,
          },
          reqId,
        );
        break;
      case 'UserDeleteBlock':
        this.sendIntent(
          'notebook.deleteBlock',
          {
            lectureId: message.payload.lectureId,
            blockId: message.payload.blockId,
          },
          reqId,
        );
        break;
      case 'SeekAudio':
        this.sendIntent(
          'playback.seek',
          { lectureId: message.payload.lectureId, positionMs: message.payload.positionMs },
          reqId,
        );
        break;
      case 'TogglePlayPause':
        this.sendIntent(
          'playback.togglePlayPause',
          message.payload.lectureId === undefined ? {} : { lectureId: message.payload.lectureId },
          reqId,
        );
        break;
      case 'SetPlaybackSpeed':
        this.sendIntent('playback.setSpeed', { speed: message.payload.speed }, reqId);
        break;
      case 'SearchQuery':
        this.pendingIntents.set(reqId, { op: 'notebook.search', searchQuery: message.payload.query });
        this.link.send(createIntentRequest('notebook.search', { query: message.payload.query }, reqId));
        break;
      case 'SaveSettings': {
        const s = message.payload.settings;
        const currentVault = this.core.read().vault;
        const isFullCorruptedReset =
          currentVault.vaultStatus === 'corrupted' &&
          s.clearApiKey === true &&
          s.clearCfAccessSecret === true &&
          s.apiKey.trim().length === 0 &&
          s.cfAccessClientSecret.trim().length === 0;
        if (isFullCorruptedReset) {
          this.sendIntent('vault.reset', {}, `${reqId}_reset`);
        }
        if (s.theme !== currentVault.theme) {
          this.sendIntent('vault.setTheme', { theme: s.theme }, `${reqId}_theme`);
        }
        const writeOnlySecrets = buildWriteOnlySecrets(s);
        this.sendIntent(
          'vault.updateEndpoint',
          writeOnlySecrets
            ? { config: buildEndpointConfigPatch(s), writeOnlySecrets }
            : { config: buildEndpointConfigPatch(s) },
          reqId,
        );
        if (s.preferences) {
          this.sendIntent('vault.updatePreferences', s.preferences, `${reqId}_prefs`);
        }
        break;
      }
      case 'TestConnection': {
        const s = message.payload.settings;
        const payload = s
          ? {
              config: buildEndpointConfigPatch(s),
              ...(buildWriteOnlySecrets(s) ? { writeOnlySecrets: buildWriteOnlySecrets(s) } : {}),
            }
          : {};
        this.pendingIntents.set(reqId, { op: 'vault.testEndpoint' });
        this.link.send(createIntentRequest('vault.testEndpoint', payload, reqId));
        break;
      }
      case 'SetTheme':
        this.sendIntent('vault.setTheme', { theme: message.payload.theme }, reqId);
        break;
      case 'ExportMarkdown':
        this.pendingIntents.set(reqId, { op: 'notebook.exportMarkdown', exportMode: message.payload.mode });
        this.link.send(
          createIntentRequest(
            'notebook.exportMarkdown',
            { lectureId: message.payload.lectureId, mode: message.payload.mode },
            reqId,
          ),
        );
        break;
      case 'SaveAnchor':
        this.sendIntent(
          'notebook.saveAnchor',
          { lectureId: message.payload.lectureId, blockId: message.payload.blockId },
          reqId,
        );
        break;
      case 'RequestPermissions':
        this.sendIntent('capture.requestPermissions', { kind: message.payload.kind }, reqId);
        break;
    }
  }

  private sendIntent<TOp extends IntentOp>(
    op: TOp,
    payload: Parameters<typeof createIntentRequest<TOp>>[1],
    intentId: string,
  ): void {
    this.link.send(createIntentRequest(op, payload, intentId));
  }

  private emitLegacy(message: KotlinToWebMessage): void {
    for (const listener of this.listeners) {
      listener(message);
    }
  }

  private emitHydrate(requestId: string | null = null): void {
    const snap = this.core.read();
    const captureTel = this.core.getLatestTelemetry('capture');
    const isIdle = snap.capture.captureState === 'IDLE';
    this.emitLegacy({
      type: 'HydrateState',
      requestId,
      payload: {
        courses: snap.document.courses,
        activeCourseId: snap.document.activeCourseId,
        lectures: snap.document.lectures,
        activeLectureId: snap.document.activeLectureId,
        blocks: snap.document.blocks,
        revision: snap.document.revision,
        theme: snap.vault.theme,
        settings: toLegacyRedactedSettings(snap.vault),
        audioStatus: {
          lectureId: snap.capture.lectureId,
          captureState: toLegacyCaptureState(snap.capture.captureState),
          elapsedMs: isIdle ? 0 : (captureTel?.elapsedMs ?? 0),
          rmsDb: isIdle ? -60 : (captureTel?.rmsDb ?? -60),
          pendingChunks: snap.capture.pendingChunks,
          isSilenced: snap.capture.isSilenced,
        },
        permissions: snap.capture.permissions,
      },
    });
  }

  private readonly handleHostFrame = (frame: HostToWebFrame): void => {
    const result = this.core.handleFrame(frame);
    if (!result.accepted) return;
    const snap = this.core.read();

    if (frame.frame === 'telemetry') {
      if (frame.kind === 'capture') {
        this.emitLegacy({
          type: 'AudioStatus',
          requestId: null,
          payload: {
            lectureId: frame.payload.lectureId,
            captureState: toLegacyCaptureState(frame.payload.captureState),
            elapsedMs: frame.payload.elapsedMs,
            rmsDb: frame.payload.rmsDb,
            pendingChunks: frame.payload.pendingChunks,
            isSilenced: frame.payload.isSilenced,
          },
        });
      } else if (frame.kind === 'playback') {
        this.emitLegacy({
          type: 'PlaybackProgress',
          requestId: null,
          payload: {
            lectureId: frame.payload.lectureId,
            positionMs: frame.payload.positionMs,
            durationMs: frame.payload.durationMs,
            isPlaying: frame.payload.isPlaying,
            speed: frame.payload.speed,
          },
        });
      } else {
        const lectureId = frame.payload.lectureId ?? snap.document.activeLectureId;
        if (!lectureId) return;
        this.emitLegacy({
          type: 'LiveTranscript',
          requestId: null,
          payload: {
            lectureId,
            text: frame.payload.text,
            timestampMs: frame.payload.timestampMs,
          },
        });
      }
      return;
    }

    if (frame.frame === 'intent_res') {
      const pending = this.pendingIntents.get(frame.intentId);
      if (!pending) return;
      this.pendingIntents.delete(frame.intentId);

      if (pending.op === 'vault.testEndpoint') {
        if (frame.ok && frame.data && typeof frame.data === 'object') {
          const health = frame.data as EndpointHealthResult;
          this.emitLegacy({
            type: 'TestConnectionResult',
            requestId: frame.intentId,
            payload: {
              ok: Boolean(health.ok),
              latencyMs: typeof health.latencyMs === 'number' ? health.latencyMs : 0,
              model: typeof health.model === 'string' ? health.model : snap.vault.endpoint.liveModel,
              error: health.error ?? null,
            },
          });
        } else {
          this.emitLegacy({
            type: 'TestConnectionResult',
            requestId: frame.intentId,
            payload: {
              ok: false,
              latencyMs: 0,
              model: snap.vault.endpoint.liveModel,
              error: frame.ok ? 'Could not reach server.' : frame.error.userMessage,
            },
          });
        }
      } else if (pending.op === 'notebook.exportMarkdown') {
        const fallbackMode = pending.exportMode ?? 'clipboard';
        if (frame.ok && frame.data && typeof frame.data === 'object') {
          const res = frame.data as Partial<ExportResultPayload>;
          this.emitLegacy({
            type: 'ExportResult',
            requestId: frame.intentId,
            payload: {
              ok: res.ok !== false,
              mode: res.mode ?? fallbackMode,
              message: typeof res.message === 'string' ? res.message : 'Saved',
            },
          });
        } else {
          this.emitLegacy({
            type: 'ExportResult',
            requestId: frame.intentId,
            payload: {
              ok: false,
              mode: fallbackMode,
              message: frame.ok ? 'Could not export notes.' : frame.error.userMessage,
            },
          });
        }
      } else if (pending.op === 'notebook.search' && frame.ok && frame.data && typeof frame.data === 'object') {
        const res = frame.data as { query?: string; hits?: SearchHit[] };
        this.emitLegacy({
          type: 'SearchResults',
          requestId: frame.intentId,
          payload: {
            query: typeof res.query === 'string' ? res.query : (pending.searchQuery ?? ''),
            hits: Array.isArray(res.hits) ? res.hits : [],
          },
        });
      }
      return;
    }

    // state_patch (ProjectionCore already updated snap cleanly!)
    switch (frame.domain) {
      case 'vault': {
        if (snap.hydrated) {
          this.emitHydrate();
        }
        break;
      }
      case 'capture': {
        const captureTel = this.core.getLatestTelemetry('capture');
        const isIdle = snap.capture.captureState === 'IDLE';
        this.emitLegacy({
          type: 'AudioStatus',
          requestId: null,
          payload: {
            lectureId: snap.capture.lectureId,
            captureState: toLegacyCaptureState(snap.capture.captureState),
            elapsedMs: isIdle ? 0 : (captureTel?.elapsedMs ?? 0),
            rmsDb: isIdle ? -60 : (captureTel?.rmsDb ?? -60),
            pendingChunks: snap.capture.pendingChunks,
            isSilenced: snap.capture.isSilenced,
          },
        });
        if (snap.hydrated && (frame.kind === 'reset' || frame.patch.permissions !== undefined)) {
          this.emitHydrate();
        }
        break;
      }
      case 'playback': {
        const playbackTel = this.core.getLatestTelemetry('playback');
        this.emitLegacy({
          type: 'PlaybackProgress',
          requestId: null,
          payload: {
            lectureId: snap.playback.lectureId,
            positionMs: snap.playback.lectureId === null ? 0 : (playbackTel?.positionMs ?? 0),
            durationMs: snap.playback.durationMs,
            isPlaying: snap.playback.isPlaying,
            speed: snap.playback.speed,
          },
        });
        break;
      }
      case 'notebook': {
        if (frame.kind === 'reset') {
          this.emitHydrate();
        } else {
          const p = frame.patch;
          if (result.appliedMutations && result.appliedMutations.length > 0 && result.appliedLectureId) {
            this.emitLegacy({
              type: 'ApplyPatchOps',
              requestId: null,
              payload: {
                lectureId: result.appliedLectureId,
                revision: result.appliedRevision ?? snap.document.revision,
                mutations: [...result.appliedMutations],
              },
            });
          }
          if (p.searchHits !== undefined || p.searchQuery !== undefined) {
            this.emitLegacy({
              type: 'SearchResults',
              requestId: null,
              payload: {
                query: snap.document.searchQuery ?? '',
                hits: snap.document.searchHits ?? [],
              },
            });
          }
          if (
            p.courses !== undefined ||
            p.lectures !== undefined ||
            p.activeCourseId !== undefined ||
            p.activeLectureId !== undefined
          ) {
            if (snap.hydrated) {
              this.emitHydrate();
            }
          }
        }
        break;
      }
    }
  };
}
