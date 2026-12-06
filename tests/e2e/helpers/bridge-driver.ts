import { expect, type Page } from '@playwright/test';
import type {
  AppTheme,
  HostToWebFrame,
  IntentOp,
  IntentRequest,
  KotlinToWebMessage,
  WebMessageType,
  WebToKotlinMessage,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';

type MessageListener = (event: MessageEvent) => void;

interface E2eHostLinkObject {
  postMessage: (raw: string) => void;
  addEventListener: (type: 'message', listener: MessageListener) => void;
  removeEventListener: (type: 'message', listener: MessageListener) => void;
}

interface E2eHostLinkController {
  injectFrame: (frame: HostToWebFrame) => void;
}

interface E2eHostLinkShimController {
  injectLegacyEnvelope: (envelope: KotlinToWebMessage) => void;
}

interface E2eWindowHooks extends Window {
  __e2eInitInstalled?: boolean;
  __e2eNativeDialogCalls?: string[];
  __e2eOutboundIntents?: IntentRequest[];
  __e2eOutboundMessages?: WebToKotlinMessage[];
  __e2eCapturedPorts?: MessagePort[];
  __keyleafHostLink?: E2eHostLinkObject;
  __e2eHostLink?: E2eHostLinkController;
  __e2eHostLinkShim?: E2eHostLinkShimController;
  __keyleafNative?: {
    postMessage: (raw: string) => void;
  };
  __keyleafMock?: {
    pushKotlinMessage?: (envelope: KotlinToWebMessage) => void;
  };
  __KEYLEAF_BRIDGE_MOCK__?: {
    dispatch?: (envelope: KotlinToWebMessage) => void;
  };
}

export class BridgeDriver {
  private initInstalled = false;

  constructor(private readonly page: Page) {}

  async installTransportTap(): Promise<void> {
    if (this.initInstalled) return;
    this.initInstalled = true;

    await this.page.addInitScript(() => {
      const w = window as unknown as E2eWindowHooks;
      if (w.__e2eInitInstalled) return;
      w.__e2eInitInstalled = true;
      w.__e2eNativeDialogCalls = [];
      w.__e2eOutboundIntents = [];
      w.__e2eOutboundMessages = [];
      w.__e2eCapturedPorts = [];

      const recordOutbound = (raw: unknown) => {
        let parsed: unknown = raw;
        if (typeof raw === 'string') {
          try {
            parsed = JSON.parse(raw);
          } catch {
            return;
          }
        }
        if (
          parsed &&
          typeof parsed === 'object' &&
          'type' in parsed &&
          'payload' in parsed &&
          typeof (parsed as { type: unknown }).type === 'string'
        ) {
          w.__e2eOutboundMessages!.push(parsed as WebToKotlinMessage);
        }
      };

      const wrapDialog = (name: 'alert' | 'confirm' | 'prompt', fallback: unknown) => {
        Object.defineProperty(window, name, {
          configurable: true,
          writable: true,
          value: (message?: unknown) => {
            w.__e2eNativeDialogCalls!.push(`${name}:${String(message ?? '')}`);
            return fallback;
          },
        });
      };

      wrapDialog('alert', undefined);
      wrapDialog('confirm', false);
      wrapDialog('prompt', null);

      /**
       * Temporary Phase 1A.3c-2 legacy-envelope <-> 4-frame HostLink shim.
       * Installed ONLY inside Playwright's test browser via addInitScript so production
       * Android WebView and web builds never expose test hooks. Deleted in PR 1A.3d.
       */
      const hostListeners = new Set<MessageListener>();
      const generations = {
        notebook: 0,
        capture: 0,
        playback: 0,
        vault: 0,
      };
      let lastTheme: AppTheme = 'light';
      let lastHasApiKey = false;
      let lastHasCfAccess = false;
      let lastSettings = {
        baseUrl: '',
        apiKey: '',
        liveModel: '',
        consolidatorModel: '',
        cfAccessClientId: '',
        cfAccessClientSecret: '',
        theme: 'light' as AppTheme,
      };
      let lastPreferences: Record<string, unknown> = {
        summaryStyle: 'auto',
        customSummaryPrompt: '',
        finalReviewDepth: 'thorough',
        capturePace: 'balanced',
        micSensitivity: 75,
        noiseSuppression: true,
        autoRecordMeetings: true,
        saveLocalAudioBackup: false,
      };
      let lastCapture = {
        lectureId: null as string | null,
        captureState: 'IDLE',
        pendingChunks: 0,
        isSilenced: false,
      };
      let lastPlayback = {
        lectureId: null as string | null,
        durationMs: 0,
        isPlaying: false,
        speed: 1.0,
      };
      let lastSearchIntentId: string | null = null;
      let lastTestIntentId: string | null = null;
      let lastExportIntentId: string | null = null;

      const syncStateFromEmittedFrame = (frame: Record<string, unknown>) => {
        if (frame.frame !== 'state_patch') return;
        const domain = frame.domain;
        const gen = frame.generation;
        if (
          typeof domain === 'string' &&
          domain in generations &&
          typeof gen === 'number' &&
          Number.isInteger(gen)
        ) {
          const key = domain as keyof typeof generations;
          if (gen > generations[key]) {
            generations[key] = gen;
          }
        }
        const patch =
          frame.patch && typeof frame.patch === 'object'
            ? (frame.patch as Record<string, unknown>)
            : null;
        if (!patch) return;

        if (domain === 'vault') {
          if (patch.theme === 'light' || patch.theme === 'dark') {
            lastTheme = patch.theme;
            lastSettings = { ...lastSettings, theme: patch.theme };
          }
          if (typeof patch.hasApiKey === 'boolean') {
            lastHasApiKey = patch.hasApiKey;
          }
          if (typeof patch.hasCfAccess === 'boolean') {
            lastHasCfAccess = patch.hasCfAccess;
          }
          if (patch.endpoint && typeof patch.endpoint === 'object') {
            const ep = patch.endpoint as Record<string, unknown>;
            lastSettings = {
              ...lastSettings,
              baseUrl: typeof ep.baseUrl === 'string' ? ep.baseUrl : lastSettings.baseUrl,
              liveModel: typeof ep.liveModel === 'string' ? ep.liveModel : lastSettings.liveModel,
              consolidatorModel:
                typeof ep.consolidatorModel === 'string'
                  ? ep.consolidatorModel
                  : lastSettings.consolidatorModel,
              cfAccessClientId:
                typeof ep.cfAccessClientId === 'string'
                  ? ep.cfAccessClientId
                  : lastSettings.cfAccessClientId,
            };
          }
          if (patch.preferences && typeof patch.preferences === 'object') {
            lastPreferences = {
              ...lastPreferences,
              ...(patch.preferences as Record<string, unknown>),
            };
          }
        } else if (domain === 'capture') {
          lastCapture = {
            lectureId:
              patch.lectureId === null || typeof patch.lectureId === 'string'
                ? patch.lectureId
                : lastCapture.lectureId,
            captureState:
              typeof patch.captureState === 'string'
                ? patch.captureState
                : lastCapture.captureState,
            pendingChunks:
              typeof patch.pendingChunks === 'number'
                ? patch.pendingChunks
                : lastCapture.pendingChunks,
            isSilenced:
              typeof patch.isSilenced === 'boolean' ? patch.isSilenced : lastCapture.isSilenced,
          };
        } else if (domain === 'playback') {
          lastPlayback = {
            lectureId:
              patch.lectureId === null || typeof patch.lectureId === 'string'
                ? patch.lectureId
                : lastPlayback.lectureId,
            durationMs:
              typeof patch.durationMs === 'number' ? patch.durationMs : lastPlayback.durationMs,
            isPlaying:
              typeof patch.isPlaying === 'boolean' ? patch.isPlaying : lastPlayback.isPlaying,
            speed: typeof patch.speed === 'number' ? patch.speed : lastPlayback.speed,
          };
        }
      };

      const emitHostFrame = (frame: Record<string, unknown>) => {
        syncStateFromEmittedFrame(frame);
        const serialized = JSON.stringify(frame);
        const event = new MessageEvent('message', { data: serialized });
        for (const listener of [...hostListeners]) {
          try {
            listener(event);
          } catch {
            // Keep delivering frames to remaining listeners
          }
        }
      };

      const emitReplyOk = (intentId: string, data?: unknown) => {
        emitHostFrame(
          data !== undefined
            ? { frame: 'intent_res', intentId, ok: true, data }
            : { frame: 'intent_res', intentId, ok: true },
        );
      };

      const mergeSettingsFromVaultIntent = (
        payload: Record<string, unknown>,
      ): Record<string, unknown> => {
        const cfg =
          payload.config && typeof payload.config === 'object'
            ? (payload.config as Record<string, unknown>)
            : {};
        const sec =
          payload.writeOnlySecrets && typeof payload.writeOnlySecrets === 'object'
            ? (payload.writeOnlySecrets as Record<string, unknown>)
            : undefined;
        const next: Record<string, unknown> = {
          ...lastSettings,
          baseUrl: typeof cfg.baseUrl === 'string' ? cfg.baseUrl : lastSettings.baseUrl,
          liveModel: typeof cfg.liveModel === 'string' ? cfg.liveModel : lastSettings.liveModel,
          consolidatorModel:
            typeof cfg.consolidatorModel === 'string'
              ? cfg.consolidatorModel
              : lastSettings.consolidatorModel,
          cfAccessClientId:
            typeof cfg.cfAccessClientId === 'string'
              ? cfg.cfAccessClientId
              : lastSettings.cfAccessClientId,
          apiKey:
            sec && sec.apiKey === null
              ? ''
              : sec && typeof sec.apiKey === 'string'
                ? sec.apiKey
                : lastSettings.apiKey,
          cfAccessClientSecret:
            sec && sec.cfAccessClientSecret === null
              ? ''
              : sec && typeof sec.cfAccessClientSecret === 'string'
                ? sec.cfAccessClientSecret
                : lastSettings.cfAccessClientSecret,
          theme: lastTheme,
        };
        if (sec && sec.apiKey === null) {
          next.clearApiKey = true;
        }
        if (sec && sec.cfAccessClientSecret === null) {
          next.clearCfAccessSecret = true;
        }
        return next;
      };

      const handleHostIntentRequest = (raw: string) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object') return;
        const req = parsed as {
          frame?: unknown;
          intentId?: unknown;
          domain?: unknown;
          op?: unknown;
          payload?: Record<string, unknown>;
        };
        if (
          req.frame !== 'intent_req' ||
          typeof req.op !== 'string' ||
          typeof req.intentId !== 'string' ||
          typeof req.domain !== 'string'
        ) {
          recordOutbound(parsed);
          return;
        }
        w.__e2eOutboundIntents!.push(parsed as IntentRequest);
        const intentId = req.intentId;
        const p = req.payload && typeof req.payload === 'object' ? req.payload : {};

        switch (req.op) {
          case 'notebook.ready':
            recordOutbound({
              type: 'Ready',
              payload: { anchorBlockId: (p.anchorBlockId as string | null | undefined) ?? null },
            });
            emitReplyOk(intentId);
            return;
          case 'notebook.selectCourse':
            recordOutbound({ type: 'SelectCourse', payload: { courseId: p.courseId } });
            emitReplyOk(intentId);
            return;
          case 'notebook.saveCourse':
            recordOutbound({
              type: 'SaveCourse',
              payload: {
                id: p.id ?? null,
                title: p.title,
                colorHex: p.colorHex,
                glossaryHint: p.glossaryHint ?? '',
              },
            });
            emitReplyOk(intentId);
            return;
          case 'notebook.deleteCourse':
            recordOutbound({ type: 'DeleteCourse', payload: { courseId: p.courseId } });
            emitReplyOk(intentId);
            return;
          case 'notebook.selectLecture':
            recordOutbound({ type: 'SelectLecture', payload: { lectureId: p.lectureId } });
            emitReplyOk(intentId);
            return;
          case 'notebook.deleteLecture':
            recordOutbound({ type: 'DeleteLecture', payload: { lectureId: p.lectureId } });
            emitReplyOk(intentId);
            return;
          case 'notebook.editBlock':
            recordOutbound({ type: 'UserEditBlock', payload: p });
            emitReplyOk(intentId);
            return;
          case 'notebook.createBlock':
            recordOutbound({ type: 'UserCreateBlock', payload: p });
            emitReplyOk(intentId);
            return;
          case 'notebook.deleteBlock':
            recordOutbound({ type: 'UserDeleteBlock', payload: p });
            emitReplyOk(intentId);
            return;
          case 'notebook.search': {
            const query = typeof p.query === 'string' ? p.query : '';
            recordOutbound({ type: 'SearchQuery', payload: { query } });
            if (query.trim().length === 0) {
              emitHostFrame({
                frame: 'state_patch',
                kind: 'delta',
                generation: generations.notebook,
                domain: 'notebook',
                patch: { searchQuery: '', searchHits: [] },
              });
              emitReplyOk(intentId, { query: '', hits: [] });
            } else {
              lastSearchIntentId = intentId;
            }
            return;
          }
          case 'notebook.exportMarkdown':
            lastExportIntentId = intentId;
            recordOutbound({
              type: 'ExportMarkdown',
              payload: { lectureId: p.lectureId, mode: p.mode },
            });
            return;
          case 'notebook.saveAnchor':
            recordOutbound({
              type: 'SaveAnchor',
              payload: {
                lectureId: p.lectureId,
                blockId: (p.blockId as string | null | undefined) ?? null,
              },
            });
            emitReplyOk(intentId);
            return;
          case 'capture.start':
            recordOutbound({
              type: 'StartLecture',
              payload: {
                courseId: p.courseId,
                ...(p.title !== undefined ? { title: p.title } : {}),
              },
            });
            emitReplyOk(intentId);
            return;
          case 'capture.pause':
            recordOutbound({ type: 'PauseLecture', payload: { lectureId: p.lectureId } });
            emitReplyOk(intentId);
            return;
          case 'capture.resume':
            recordOutbound({ type: 'ResumeLecture', payload: { lectureId: p.lectureId } });
            emitReplyOk(intentId);
            return;
          case 'capture.stop':
            recordOutbound({ type: 'StopLecture', payload: { lectureId: p.lectureId } });
            emitReplyOk(intentId);
            return;
          case 'capture.selectSource':
            emitHostFrame({
              frame: 'state_patch',
              kind: 'delta',
              generation: generations.capture,
              domain: 'capture',
              patch: { activeSourceId: p.sourceId },
            });
            emitReplyOk(intentId);
            return;
          case 'capture.requestPermissions':
            recordOutbound({ type: 'RequestPermissions', payload: { kind: p.kind } });
            emitReplyOk(intentId);
            return;
          case 'playback.seek':
            recordOutbound({
              type: 'SeekAudio',
              payload: { lectureId: p.lectureId, positionMs: p.positionMs },
            });
            emitReplyOk(intentId);
            return;
          case 'playback.togglePlayPause': {
            const lectureId = (p.lectureId as string | null | undefined) ?? null;
            recordOutbound({ type: 'TogglePlayPause', payload: { lectureId } });
            if (lectureId === null) {
              lastPlayback = {
                lectureId: null,
                durationMs: lastPlayback.durationMs,
                isPlaying: false,
                speed: lastPlayback.speed,
              };
              generations.playback += 1;
              emitHostFrame({
                frame: 'state_patch',
                kind: 'reset',
                generation: generations.playback,
                domain: 'playback',
                patch: {
                  ...lastPlayback,
                  available: false,
                },
              });
            }
            emitReplyOk(intentId);
            return;
          }
          case 'playback.setSpeed':
            recordOutbound({ type: 'SetPlaybackSpeed', payload: { speed: p.speed } });
            emitReplyOk(intentId);
            return;
          case 'vault.setTheme': {
            const theme: AppTheme = p.theme === 'dark' ? 'dark' : 'light';
            lastTheme = theme;
            lastSettings = { ...lastSettings, theme };
            recordOutbound({ type: 'SetTheme', payload: { theme } });
            emitHostFrame({
              frame: 'state_patch',
              kind: 'delta',
              generation: generations.vault,
              domain: 'vault',
              patch: { theme },
            });
            emitReplyOk(intentId);
            return;
          }
          case 'vault.updatePreferences': {
            lastPreferences = { ...lastPreferences, ...p };
            emitHostFrame({
              frame: 'state_patch',
              kind: 'delta',
              generation: generations.vault,
              domain: 'vault',
              patch: { preferences: { ...lastPreferences } },
            });
            emitReplyOk(intentId);
            return;
          }
          case 'vault.updateEndpoint': {
            const sec =
              p.writeOnlySecrets && typeof p.writeOnlySecrets === 'object'
                ? (p.writeOnlySecrets as Record<string, unknown>)
                : undefined;
            const merged = mergeSettingsFromVaultIntent(p);
            lastSettings = {
              baseUrl: String(merged.baseUrl ?? ''),
              apiKey: String(merged.apiKey ?? ''),
              liveModel: String(merged.liveModel ?? ''),
              consolidatorModel: String(merged.consolidatorModel ?? ''),
              cfAccessClientId: String(merged.cfAccessClientId ?? ''),
              cfAccessClientSecret: String(merged.cfAccessClientSecret ?? ''),
              theme: lastTheme,
            };
            const nextHasApiKey =
              sec && sec.apiKey === null
                ? false
                : sec && typeof sec.apiKey === 'string' && sec.apiKey.trim().length > 0
                  ? true
                  : lastHasApiKey || lastSettings.apiKey.trim().length > 0;
            const nextHasCfAccess =
              sec && sec.cfAccessClientSecret === null
                ? false
                : sec &&
                    typeof sec.cfAccessClientSecret === 'string' &&
                    sec.cfAccessClientSecret.trim().length > 0
                  ? true
                  : lastHasCfAccess || lastSettings.cfAccessClientSecret.trim().length > 0;
            lastHasApiKey = nextHasApiKey;
            lastHasCfAccess = nextHasCfAccess;
            recordOutbound({ type: 'SaveSettings', payload: { settings: merged } });
            emitHostFrame({
              frame: 'state_patch',
              kind: 'delta',
              generation: generations.vault,
              domain: 'vault',
              patch: {
                endpoint: {
                  baseUrl: lastSettings.baseUrl,
                  liveModel: lastSettings.liveModel,
                  consolidatorModel: lastSettings.consolidatorModel,
                  cfAccessClientId: lastSettings.cfAccessClientId,
                },
                hasApiKey: nextHasApiKey,
                hasCfAccess: nextHasCfAccess,
                vaultStatus: 'ok',
              },
            });
            emitReplyOk(intentId);
            return;
          }
          case 'vault.testEndpoint': {
            lastTestIntentId = intentId;
            const candidate = mergeSettingsFromVaultIntent(p);
            recordOutbound({ type: 'TestConnection', payload: { settings: candidate } });
            return;
          }
          case 'vault.reset': {
            lastSettings = { ...lastSettings, apiKey: '', cfAccessClientSecret: '' };
            lastHasApiKey = false;
            lastHasCfAccess = false;
            emitHostFrame({
              frame: 'state_patch',
              kind: 'delta',
              generation: generations.vault,
              domain: 'vault',
              patch: { hasApiKey: false, hasCfAccess: false, vaultStatus: 'ok' },
            });
            emitReplyOk(intentId);
            return;
          }
          default:
            emitReplyOk(intentId);
            return;
        }
      };

      const injectLegacyEnvelope = (env: KotlinToWebMessage) => {
        switch (env.type) {
          case 'HydrateState': {
            const p = env.payload;
            const s = p.settings as typeof p.settings & {
              hasApiKey?: boolean;
              hasCfAccess?: boolean;
              vaultStatus?: 'ok' | 'corrupted';
              preferences?: Record<string, unknown>;
            };
            lastTheme = p.theme;
            lastSettings = {
              baseUrl: s.baseUrl,
              apiKey: s.apiKey,
              liveModel: s.liveModel,
              consolidatorModel: s.consolidatorModel,
              cfAccessClientId: s.cfAccessClientId,
              cfAccessClientSecret: s.cfAccessClientSecret,
              theme: p.theme,
            };
            if (s.preferences && typeof s.preferences === 'object') {
              lastPreferences = { ...lastPreferences, ...s.preferences };
            }
            const vaultStatus = s.vaultStatus === 'corrupted' ? 'corrupted' : 'ok';
            const hasApiKey =
              vaultStatus !== 'corrupted' &&
              (s.hasApiKey === true || s.apiKey.trim().length > 0);
            const hasCfAccess =
              vaultStatus !== 'corrupted' &&
              (s.hasCfAccess === true || s.cfAccessClientSecret.trim().length > 0);

            generations.vault += 1;
            emitHostFrame({
              frame: 'state_patch',
              kind: 'reset',
              generation: generations.vault,
              domain: 'vault',
              patch: {
                theme: p.theme,
                endpoint: {
                  baseUrl: s.baseUrl,
                  liveModel: s.liveModel,
                  consolidatorModel: s.consolidatorModel,
                  cfAccessClientId: s.cfAccessClientId,
                },
                hasApiKey,
                hasCfAccess,
                vaultStatus,
                preferences: { ...lastPreferences },
                capabilities: {
                  cloudSync: false,
                  byokMode: true,
                  assistantAvailable: false,
                },
              },
            });

            lastCapture = {
              lectureId: p.audioStatus.lectureId,
              captureState: p.audioStatus.captureState,
              pendingChunks: p.audioStatus.pendingChunks,
              isSilenced: p.audioStatus.isSilenced,
            };
            generations.capture += 1;
            emitHostFrame({
              frame: 'state_patch',
              kind: 'reset',
              generation: generations.capture,
              domain: 'capture',
              patch: {
                lectureId: p.audioStatus.lectureId,
                captureState: p.audioStatus.captureState,
                activeSourceId: 'mic_default',
                captureSources: [{ id: 'mic_default', label: 'Microphone', kind: 'mic' }],
                pendingChunks: p.audioStatus.pendingChunks,
                isSilenced: p.audioStatus.isSilenced,
                permissions: { ...p.permissions },
                lastAbnormalTermination: p.permissions.batteryUnrestricted
                  ? null
                  : {
                      occurredAtMs: Date.now(),
                      lectureId: p.activeLectureId,
                      reason: 'legacy_battery_restricted',
                      oemGuidanceAvailable: true,
                    },
              },
            });
            emitHostFrame({
              frame: 'telemetry',
              kind: 'capture',
              payload: {
                lectureId: p.audioStatus.lectureId,
                captureState: p.audioStatus.captureState,
                elapsedMs: p.audioStatus.elapsedMs,
                rmsDb: p.audioStatus.rmsDb,
                pendingChunks: p.audioStatus.pendingChunks,
                isSilenced: p.audioStatus.isSilenced,
              },
            });

            generations.notebook += 1;
            emitHostFrame({
              frame: 'state_patch',
              kind: 'reset',
              generation: generations.notebook,
              domain: 'notebook',
              revision: p.revision,
              patch: {
                courses: p.courses,
                activeCourseId: p.activeCourseId,
                lectures: p.lectures,
                activeLectureId: p.activeLectureId,
                blocks: p.blocks.filter((b) => b.status !== 'retracted'),
                revision: p.revision,
                qaTurns: [],
                refinement: { phase: 'idle', lectureId: null, label: '', progress: 0 },
                searchQuery: '',
                searchHits: [],
              },
            });
            return;
          }

          case 'ApplyPatchOps': {
            const p = env.payload;
            emitHostFrame({
              frame: 'state_patch',
              kind: 'delta',
              generation: generations.notebook,
              domain: 'notebook',
              revision: p.revision,
              patch: {
                lectureId: p.lectureId,
                revision: p.revision,
                mutations: p.mutations,
              },
            });
            return;
          }

          case 'LiveTranscript': {
            const p = env.payload;
            emitHostFrame({
              frame: 'telemetry',
              kind: 'caption',
              payload: {
                lectureId: p.lectureId,
                text: p.text,
                timestampMs: p.timestampMs,
                source: 'live_audio',
              },
            });
            return;
          }

          case 'AudioStatus': {
            const p = env.payload;
            const coldChanged =
              lastCapture.lectureId !== p.lectureId ||
              lastCapture.captureState !== p.captureState ||
              lastCapture.pendingChunks !== p.pendingChunks ||
              lastCapture.isSilenced !== p.isSilenced;
            if (coldChanged) {
              lastCapture = {
                lectureId: p.lectureId,
                captureState: p.captureState,
                pendingChunks: p.pendingChunks,
                isSilenced: p.isSilenced,
              };
              emitHostFrame({
                frame: 'state_patch',
                kind: 'delta',
                generation: generations.capture,
                domain: 'capture',
                patch: { ...lastCapture },
              });
            }
            emitHostFrame({
              frame: 'telemetry',
              kind: 'capture',
              payload: {
                lectureId: p.lectureId,
                captureState: p.captureState,
                elapsedMs: p.elapsedMs,
                rmsDb: p.rmsDb,
                pendingChunks: p.pendingChunks,
                isSilenced: p.isSilenced,
              },
            });
            return;
          }

          case 'PlaybackProgress': {
            const p = env.payload;
            const coldChanged =
              lastPlayback.lectureId !== p.lectureId ||
              lastPlayback.durationMs !== p.durationMs ||
              lastPlayback.isPlaying !== p.isPlaying ||
              lastPlayback.speed !== p.speed;
            if (coldChanged) {
              lastPlayback = {
                lectureId: p.lectureId,
                durationMs: p.durationMs,
                isPlaying: p.isPlaying,
                speed: p.speed,
              };
              generations.playback += 1;
              emitHostFrame({
                frame: 'state_patch',
                kind: 'reset',
                generation: generations.playback,
                domain: 'playback',
                patch: {
                  ...lastPlayback,
                  available: Boolean(p.lectureId),
                },
              });
            }
            emitHostFrame({
              frame: 'telemetry',
              kind: 'playback',
              payload: {
                lectureId: p.lectureId,
                positionMs: p.positionMs,
                durationMs: p.durationMs,
                isPlaying: p.isPlaying,
                speed: p.speed,
              },
            });
            return;
          }

          case 'SearchResults': {
            const p = env.payload;
            emitHostFrame({
              frame: 'state_patch',
              kind: 'delta',
              generation: generations.notebook,
              domain: 'notebook',
              patch: {
                searchQuery: p.query,
                searchHits: p.hits,
              },
            });
            if (lastSearchIntentId) {
              const id = lastSearchIntentId;
              lastSearchIntentId = null;
              emitReplyOk(id, p);
            }
            return;
          }

          case 'TestConnectionResult': {
            const id = lastTestIntentId ?? 'e2e_test_endpoint';
            lastTestIntentId = null;
            emitReplyOk(id, env.payload);
            return;
          }

          case 'ExportResult': {
            const id = lastExportIntentId ?? 'e2e_export_markdown';
            lastExportIntentId = null;
            emitReplyOk(id, env.payload);
            return;
          }
        }
      };

      if (!w.__keyleafHostLink) {
        w.__keyleafHostLink = {
          postMessage: (raw: string) => {
            handleHostIntentRequest(raw);
          },
          addEventListener: (type: 'message', listener: MessageListener) => {
            if (type === 'message') hostListeners.add(listener);
          },
          removeEventListener: (type: 'message', listener: MessageListener) => {
            if (type === 'message') hostListeners.delete(listener);
          },
        };
        w.__e2eHostLink = {
          injectFrame: (frame: HostToWebFrame) => {
            emitHostFrame(frame as unknown as Record<string, unknown>);
          },
        };
        w.__e2eHostLinkShim = { injectLegacyEnvelope };
      }

      if (!w.__keyleafNative) {
        w.__keyleafNative = {
          postMessage: (raw: string) => {
            recordOutbound(raw);
          },
        };
      }

      const origWindowPostMessage = window.postMessage.bind(window);
      window.postMessage = function (
        message: unknown,
        targetOriginOrOptions?: string | WindowPostMessageOptions,
        transfer?: Transferable[],
      ) {
        recordOutbound(message);
        if (typeof targetOriginOrOptions === 'string') {
          return origWindowPostMessage(message, targetOriginOrOptions, transfer);
        }
        return origWindowPostMessage(message, targetOriginOrOptions);
      } as typeof window.postMessage;

      if (typeof MessagePort !== 'undefined') {
        const origPortPost = MessagePort.prototype.postMessage;
        MessagePort.prototype.postMessage = function (
          this: MessagePort,
          message: unknown,
          transfer?: Transferable[] | StructuredSerializeOptions,
        ) {
          if (!w.__e2eCapturedPorts!.includes(this)) {
            w.__e2eCapturedPorts!.push(this);
          }
          recordOutbound(message);
          return origPortPost.call(this, message, transfer as StructuredSerializeOptions);
        };
      }
    });
  }

  async open(urlPath = '/'): Promise<void> {
    await this.installTransportTap();
    await this.page.goto(urlPath, { waitUntil: 'domcontentloaded' });
    await this.page.waitForFunction(() => {
      const root = document.getElementById('root');
      return Boolean(root && root.childElementCount > 0);
    });
    await this.page.waitForLoadState('networkidle');
  }

  // ─── Primary 4-Frame HostLink E2E Transport API ────────────────────────────

  async injectFrame(frame: HostToWebFrame): Promise<void> {
    await this.page.evaluate((hostFrame) => {
      const w = window as unknown as E2eWindowHooks;
      if (!w.__e2eHostLink?.injectFrame) {
        throw new Error(
          'HostLink E2E transport not installed. Call driver.open() or driver.installTransportTap() first.',
        );
      }
      w.__e2eHostLink.injectFrame(hostFrame);
    }, frame);
  }

  async injectFrames(frames: readonly HostToWebFrame[]): Promise<void> {
    await this.page.evaluate((hostFrames) => {
      const w = window as unknown as E2eWindowHooks;
      if (!w.__e2eHostLink?.injectFrame) {
        throw new Error(
          'HostLink E2E transport not installed. Call driver.open() or driver.installTransportTap() first.',
        );
      }
      for (const frame of hostFrames) {
        w.__e2eHostLink.injectFrame(frame);
      }
    }, [...frames]);
  }

  async drainIntents(): Promise<IntentRequest[]> {
    return await this.page.evaluate(() => {
      const w = window as unknown as E2eWindowHooks;
      const items = w.__e2eOutboundIntents ?? [];
      w.__e2eOutboundIntents = [];
      return items;
    });
  }

  async waitForIntent<TOp extends IntentOp>(
    op: TOp,
    timeoutMs?: number,
  ): Promise<Extract<IntentRequest, { op: TOp }>>;
  async waitForIntent(op: string, timeoutMs?: number): Promise<IntentRequest>;
  async waitForIntent(op: string, timeoutMs = 5_000): Promise<IntentRequest> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.page.evaluate((targetOp) => {
        const w = window as unknown as E2eWindowHooks;
        const list = w.__e2eOutboundIntents ?? [];
        const idx = list.findIndex((intent) => intent.op === targetOp);
        if (idx === -1) return null;
        const [item] = list.splice(idx, 1);
        return item ?? null;
      }, op);

      if (found) {
        return found;
      }
      await this.page.waitForTimeout(50);
    }
    throw new Error(`Timed out waiting ${timeoutMs}ms for outbound HostLink intent "${op}"`);
  }

  // ─── Temporary Legacy Envelope Shim (Retained Only for Untouched tier4/tier5 until PR 1A.3d-2) ───

  async injectEnvelope(envelope: KotlinToWebMessage): Promise<void> {
    await this.page.evaluate((env) => {
      const w = window as unknown as E2eWindowHooks;
      if (w.__e2eHostLinkShim?.injectLegacyEnvelope) {
        w.__e2eHostLinkShim.injectLegacyEnvelope(env);
        return;
      }

      if (w.__KEYLEAF_BRIDGE_MOCK__?.dispatch) {
        w.__KEYLEAF_BRIDGE_MOCK__.dispatch(env);
        return;
      }

      if (w.__keyleafMock?.pushKotlinMessage) {
        w.__keyleafMock.pushKotlinMessage(env);
        return;
      }

      if (w.__e2eCapturedPorts && w.__e2eCapturedPorts.length > 0) {
        const serialized = JSON.stringify(env);
        for (const port of w.__e2eCapturedPorts) {
          port.dispatchEvent(new MessageEvent('message', { data: serialized }));
        }
      }

      window.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify(env),
          origin: window.location.origin,
        }),
      );
    }, envelope);
  }

  async drainOutbound(): Promise<WebToKotlinMessage[]> {
    return await this.page.evaluate(() => {
      const w = window as unknown as E2eWindowHooks;
      const items = w.__e2eOutboundMessages ?? [];
      w.__e2eOutboundMessages = [];
      return items;
    });
  }

  async waitForOutbound<K extends WebMessageType>(
    type: K,
    timeoutMs = 5_000,
  ): Promise<Extract<WebToKotlinMessage, { type: K }>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.page.evaluate((targetType) => {
        const w = window as unknown as E2eWindowHooks;
        const list = w.__e2eOutboundMessages ?? [];
        const idx = list.findIndex((m) => m.type === targetType);
        if (idx === -1) return null;
        const [item] = list.splice(idx, 1);
        return item ?? null;
      }, type);

      if (found) {
        return found as Extract<WebToKotlinMessage, { type: K }>;
      }
      await this.page.waitForTimeout(50);
    }
    throw new Error(`Timed out waiting ${timeoutMs}ms for outbound bridge message "${type}"`);
  }

  async getTheme(): Promise<AppTheme> {
    const attr = await this.page.locator('html').getAttribute('data-theme');
    if (attr !== 'light' && attr !== 'dark') {
      throw new Error(`Expected html[data-theme] to be "light" or "dark", got "${attr}"`);
    }
    return attr;
  }

  async setTheme(theme: AppTheme): Promise<void> {
    const current = await this.getTheme();
    if (current === theme) return;

    const segmentedGroup = this.page.locator('[role="radiogroup"], [role="tablist"]');
    const segOption = segmentedGroup
      .getByRole('radio', { name: new RegExp(`^${theme}$`, 'i') })
      .or(segmentedGroup.getByRole('tab', { name: new RegExp(`^${theme}$`, 'i') }))
      .first();

    if (await segOption.isVisible().catch(() => false)) {
      await segOption.click();
    } else {
      const toggle = this.page
        .locator('button[aria-label*="mode" i]')
        .first();
      await expect(toggle).toBeVisible();
      await toggle.click();
    }

    await expect(this.page.locator('html')).toHaveAttribute('data-theme', theme);
  }

  async toggleThemeUi(): Promise<AppTheme> {
    const current = await this.getTheme();
    const expectedNext: AppTheme = current === 'light' ? 'dark' : 'light';
    await this.setTheme(expectedNext);
    return expectedNext;
  }

  async createCourseUi(opts: {
    title: string;
    colorLabel?: string;
    topicKeywords?: string;
  }): Promise<void> {
    const newCourseBtn = this.page
      .getByRole('button', { name: /New Course/i })
      .first();
    await expect(newCourseBtn).toBeVisible();
    await newCourseBtn.click();

    const dialog = this.page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/Course Name/i).fill(opts.title);

    if (opts.colorLabel) {
      await dialog
        .getByRole('radio', { name: new RegExp(opts.colorLabel, 'i') })
        .or(dialog.getByRole('button', { name: new RegExp(opts.colorLabel, 'i') }))
        .first()
        .click();
    }
    if (opts.topicKeywords !== undefined) {
      await dialog.getByLabel(/Topic Keywords/i).fill(opts.topicKeywords);
    }
    await dialog.getByRole('button', { name: APPROVED_CONTROL_TEXT.createCourse }).click();
    await expect(dialog).toBeHidden();
  }

  async selectCourseUi(title: string): Promise<void> {
    await this.page.getByRole('button', { name: new RegExp(title, 'i') }).first().click();
  }

  async startLectureUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.startLecture })
      .first()
      .click();
  }

  async pauseLectureUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.pause })
      .first()
      .click();
  }

  async resumeLectureUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.resume })
      .first()
      .click();
  }

  async endLectureUi(confirm = true): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.end, exact: true })
      .first()
      .click();
    const alertDialog = this.page.getByRole('alertdialog');
    if (await alertDialog.isVisible().catch(() => false)) {
      if (confirm) {
        await alertDialog
          .getByRole('button', { name: APPROVED_CONTROL_TEXT.endLectureConfirmAction, exact: true })
          .click();
      } else {
        await alertDialog
          .getByRole('button', { name: APPROVED_CONTROL_TEXT.keepRecording, exact: true })
          .click();
      }
      await expect(alertDialog).toBeHidden();
    }
  }

  async setEditorModeUi(mode: 'Read' | 'Edit'): Promise<void> {
    const toggleBtn = this.page.locator(
      '[data-testid="edit-notes-toggle"], [data-testid="mobile-edit-toggle"]',
    ).first();
    if (await toggleBtn.isVisible().catch(() => false)) {
      const pressed = (await toggleBtn.getAttribute('aria-pressed')) === 'true';
      const wantEditing = mode === 'Edit';
      if (pressed !== wantEditing) {
        await toggleBtn.click();
      }
      return;
    }
    await this.page.getByRole('tab', { name: mode }).or(
      this.page.getByRole('radio', { name: mode }),
    ).first().click();
  }

  async openSettingsUi(): Promise<void> {
    await this.page.getByRole('button', { name: /^Settings$/i }).first().click();
    await expect(this.page.getByRole('dialog')).toBeVisible();
  }

  async saveSettingsUi(
    fields: Partial<{
      serverAddress: string;
      accessKey: string;
      fastMode: string;
      deepMode: string;
    }>,
  ): Promise<void> {
    const dialog = this.page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    if (fields.serverAddress !== undefined) {
      await dialog.getByLabel(APPROVED_CONTROL_TEXT.serverAddressLabel).fill(fields.serverAddress);
    }
    if (fields.accessKey !== undefined) {
      await dialog.getByLabel(APPROVED_CONTROL_TEXT.accessKeyLabel).fill(fields.accessKey);
    }
    if (fields.fastMode !== undefined) {
      await dialog.getByLabel(APPROVED_CONTROL_TEXT.fastNoteModeLabel).fill(fields.fastMode);
    }
    if (fields.deepMode !== undefined) {
      await dialog.getByLabel(APPROVED_CONTROL_TEXT.deepSummaryModeLabel).fill(fields.deepMode);
    }
    await dialog.getByRole('button', { name: /^Save$/i }).click();
    await expect(dialog).toBeHidden();
  }

  async testConnectionUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.testConnection })
      .click();
  }

  async searchNotesUi(query: string): Promise<void> {
    const input = this.page.getByPlaceholder(APPROVED_CONTROL_TEXT.searchPlaceholder);
    await expect(input).toBeVisible();
    await input.fill(query);
  }

  async tapTimestampUi(mmss: string): Promise<void> {
    const escaped = mmss.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await this.page
      .locator('.ProseMirror')
      .getByRole('button', { name: new RegExp(`Play audio from ${escaped}|^${escaped}$`) })
      .first()
      .click();
  }

  async clickJumpToLiveUi(): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.jumpToLive })
      .click();
  }

  async exportNotesUi(action: 'Copy Notes' | 'Save Note File'): Promise<void> {
    await this.page
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.exportButton })
      .click();
    await this.page.getByRole('menuitem', { name: action }).or(
      this.page.getByRole('button', { name: action }),
    ).first().click();
  }
}
