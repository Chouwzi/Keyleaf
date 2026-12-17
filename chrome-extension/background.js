if (typeof importScripts === 'function') importScripts('workspace-config.js');

(() => {
  'use strict';

  const MAX_CAPTION_HISTORY = 80;
  const DEDUPE_WINDOW_MS = 8000;
  const MAX_STAGE_BASE64_LENGTH = 560_000;
  const MAX_STAGE_DECODED_BYTES = 420 * 1024;
  const MAX_STAGE_CLOCK_SKEW_MS = 86_400_000;
  const MAX_PURGE_WINDOW_MS = 90_000;
  const STAGE_PORT_NAME = 'keyleaf-stage-stream';
  const SESSION_STORAGE_KEY = 'keyleaf_meet_state_v1';
  const LEGACY_SESSION_STORAGE_KEY = 'voicenote_meet_state_v1';
  const YOUTUBE_HOSTS = new Set(['www.youtube.com', 'm.youtube.com']);
  const TEAMS_HOSTS = new Set(['teams.microsoft.com', 'teams.live.com', 'teams.cloud.microsoft']);
  const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
  const YOUTUBE_LIVE_PATH_RE = /^\/live\/([A-Za-z0-9_-]{6,20})(?:[/?#]|$)/;
  const VALID_STAGE_SOURCES = new Set(['video', 'canvas', 'none']);
  const VALID_PURGE_REASONS = new Set(['ad_started', 'video_switched', 'session_ended', 'presentation_ended']);
  const HEX64_RE = /^[0-9a-f]{16}$/i;

  function sanitizeText(value, maxLen) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().slice(0, maxLen);
  }

  const {
    WORKSPACE_PREFERENCES_KEY, WORKSPACE_TRUST_KEY, LEGACY_WORKSPACE_TRUST_KEY,
    readWorkspaceTarget, readWorkspacePreferences,
  } = globalThis.__KeyleafWorkspaceConfig;

  const POSITION_KEY = 'keyleaf_meet_pill_pos_v1';
  const LEGACY_POSITION_KEY = 'voicenote_meet_pill_pos_v1';
  const MEETING_SCRIPTS = [
    {
      id: 'keyleaf-google-meet',
      matches: ['https://meet.google.com/*'],
      js: ['stage-capture.js', 'meet-content.js'],
      css: ['meet-content.css'],
    },
    {
      id: 'keyleaf-zoom-teams',
      matches: ['https://*.zoom.us/wc/*', 'https://teams.microsoft.com/*', 'https://teams.live.com/*', 'https://teams.cloud.microsoft/*'],
      js: ['stage-capture.js', 'meeting-captions.js'],
    },
    {
      id: 'keyleaf-youtube',
      matches: ['https://www.youtube.com/*', 'https://m.youtube.com/*'],
      js: ['stage-capture.js', 'youtube-content.js'],
    },
  ];

  function parseYouTubeUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== 'https:' || !YOUTUBE_HOSTS.has(url.hostname)) {
        return { isYouTubeHost: false, isWatchOrLive: false, videoId: '' };
      }
      if (url.pathname === '/watch') {
        const videoId = url.searchParams.get('v') || '';
        if (YOUTUBE_VIDEO_ID_RE.test(videoId)) {
          return { isYouTubeHost: true, isWatchOrLive: true, videoId };
        }
        return { isYouTubeHost: true, isWatchOrLive: false, videoId: '' };
      }
      const liveMatch = url.pathname.match(YOUTUBE_LIVE_PATH_RE);
      if (liveMatch && YOUTUBE_VIDEO_ID_RE.test(liveMatch[1])) {
        return { isYouTubeHost: true, isWatchOrLive: true, videoId: liveMatch[1] };
      }
      return { isYouTubeHost: true, isWatchOrLive: false, videoId: '' };
    } catch {
      return { isYouTubeHost: false, isWatchOrLive: false, videoId: '' };
    }
  }

  function resolveProviderFromUrl(url, rawUrl, endingOrPurge) {
    if (url.protocol !== 'https:') return null;
    const { hostname, pathname } = url;
    if (hostname === 'meet.google.com') return 'meet';
    if (TEAMS_HOSTS.has(hostname)) return 'teams';
    if (hostname === 'zoom.us' || hostname.endsWith('.zoom.us')) {
      const zoomRoute = endingOrPurge ? /^\/wc(?:\/|$)/ : /^\/wc\/(?:join\/)?\d+(?:\/|$)/;
      return zoomRoute.test(pathname) ? 'zoom' : null;
    }
    if (YOUTUBE_HOSTS.has(hostname)) {
      if (endingOrPurge) return 'youtube';
      return parseYouTubeUrl(rawUrl).isWatchOrLive ? 'youtube' : null;
    }
    return null;
  }

  function hasValidTopLevelTabSender(sender) {
    return sender?.frameId === 0 &&
      Number.isInteger(sender.tab?.id) &&
      Number.isInteger(sender.tab?.windowId) &&
      sender.tab.windowId >= 0;
  }

  function providerFromSender(sender, endingOrPurge) {
    if (!hasValidTopLevelTabSender(sender)) return null;
    try {
      return resolveProviderFromUrl(new URL(sender.url), sender.url, endingOrPurge);
    } catch {
      return null;
    }
  }

  function sanitizeStageSource(value) {
    return typeof value === 'string' && VALID_STAGE_SOURCES.has(value) ? value : 'none';
  }

  function sanitizeStageDimensions(value) {
    if (!value || typeof value !== 'object') return null;
    const width = Number(value.width);
    const height = Number(value.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) ||
        width < 64 || width > 8192 || height < 64 || height > 8192) {
      return null;
    }
    return { width: Math.round(width), height: Math.round(height) };
  }

  function sanitizeStageRectNorm(value) {
    if (!Array.isArray(value) || value.length !== 4) return null;
    const out = [];
    for (let i = 0; i < 4; i += 1) {
      const n = Number(value[i]);
      if (!Number.isFinite(n)) return null;
      out.push(Math.min(1000, Math.max(0, Math.round(n))));
    }
    if (out[2] <= out[0] || out[3] <= out[1]) return null;
    return out;
  }

  function sanitizeHex64(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim().toLowerCase();
    return HEX64_RE.test(trimmed) ? trimmed : null;
  }

  function sanitizeCapturedAtMs(rawValue) {
    const now = Date.now();
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue) || rawValue < 0) {
      return now;
    }
    if (rawValue > now + MAX_STAGE_CLOCK_SKEW_MS) {
      return now;
    }
    return Math.round(rawValue);
  }

  function sanitizeSourceDimension(rawValue, fallback) {
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return fallback;
    return Math.min(8192, Math.max(64, Math.round(rawValue)));
  }

  function sanitizeStageByteLength(rawValue) {
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue) || rawValue <= 0) return 0;
    return Math.min(MAX_STAGE_DECODED_BYTES, Math.round(rawValue));
  }

  function validateStageFrameCore(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.webpBase64 !== 'string' || raw.webpBase64.length === 0 ||
        raw.webpBase64.length > MAX_STAGE_BASE64_LENGTH) {
      return null;
    }
    const stageSource = raw.stageSource === 'video' || raw.stageSource === 'canvas' ? raw.stageSource : null;
    const mimeType = raw.mimeType === 'image/webp' || raw.mimeType === 'image/jpeg' ? raw.mimeType : null;
    const width = Number(raw.width);
    const height = Number(raw.height);
    if (!stageSource || !mimeType || !Number.isFinite(width) || !Number.isFinite(height) ||
        width < 64 || width > 4096 || height < 64 || height > 4096) {
      return null;
    }
    return {
      stageSource,
      mimeType,
      width: Math.round(width),
      height: Math.round(height),
    };
  }

  function sanitizeStageFrame(raw, provider) {
    const core = validateStageFrameCore(raw);
    if (!core) return null;
    const dHash = sanitizeHex64(raw.dHash) ?? '0000000000000000';
    const coreDHash = sanitizeHex64(raw.coreDHash) ?? dHash;
    const frame = {
      frameId: sanitizeText(raw.frameId, 80) || `${provider}-stage-${Date.now()}`,
      provider,
      stageSource: core.stageSource,
      capturedAtMs: sanitizeCapturedAtMs(raw.capturedAtMs),
      width: core.width,
      height: core.height,
      sourceWidth: sanitizeSourceDimension(raw.sourceWidth, core.width),
      sourceHeight: sanitizeSourceDimension(raw.sourceHeight, core.height),
      mimeType: core.mimeType,
      webpBase64: raw.webpBase64,
      byteLength: sanitizeStageByteLength(raw.byteLength),
      dHash,
      coreDHash,
      stageRectNorm: sanitizeStageRectNorm(raw.stageRectNorm),
      stageRectReliable: raw.stageRectReliable === true,
      nonChatterMad: Number.isFinite(raw.nonChatterMad) ? Math.max(0, raw.nonChatterMad) : 0,
      isSettled: raw.isSettled === true,
      chatterTileRatio: Number.isFinite(raw.chatterTileRatio) ? Math.min(1, Math.max(0, raw.chatterTileRatio)) : 0,
      captureEpoch: Number.isSafeInteger(raw.captureEpoch) && raw.captureEpoch >= 0 ? raw.captureEpoch : 0,
    };
    const videoId = sanitizeText(raw.videoId, 40);
    if (videoId) frame.videoId = videoId;
    return frame;
  }

  function sanitizeStageHeartbeat(raw, provider) {
    if (!raw || typeof raw !== 'object') return null;
    const heartbeat = {
      provider,
      presenting: raw.presenting === true,
      adPlaying: raw.adPlaying === true,
      stageSource: sanitizeStageSource(raw.stageSource),
      capturedAtMs: sanitizeCapturedAtMs(raw.capturedAtMs),
      probeCoreDHash: sanitizeHex64(raw.probeCoreDHash),
      stageRectNorm: sanitizeStageRectNorm(raw.stageRectNorm),
      stageRectReliable: raw.stageRectReliable === true,
      probeLowMotion: raw.probeLowMotion === true,
      nonChatterMad: Number.isFinite(raw.nonChatterMad) ? Math.max(0, raw.nonChatterMad) : 0,
      captureEpoch: Number.isSafeInteger(raw.captureEpoch) && raw.captureEpoch >= 0 ? raw.captureEpoch : 0,
    };
    const videoId = sanitizeText(raw.videoId, 40);
    if (videoId) heartbeat.videoId = videoId;
    return heartbeat;
  }

  function buildStagePurgePayload(provider, reason, videoId) {
    const purge = {
      provider,
      reason,
      windowMs: MAX_PURGE_WINDOW_MS,
      capturedAtMs: Date.now(),
      probeCoreDHash: null,
      stageRectNorm: null,
      stageRectReliable: false,
      probeLowMotion: false,
      captureEpoch: 0,
    };
    const safeVideoId = sanitizeText(videoId, 40);
    if (safeVideoId) purge.videoId = safeVideoId;
    return purge;
  }

  function sanitizeStagePurge(raw, provider) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.reason !== 'string' || !VALID_PURGE_REASONS.has(raw.reason)) return null;
    const windowMs = Number.isFinite(raw.windowMs)
      ? Math.min(MAX_PURGE_WINDOW_MS, Math.max(0, Math.round(raw.windowMs)))
      : MAX_PURGE_WINDOW_MS;
    const purge = {
      provider,
      reason: raw.reason,
      windowMs,
      capturedAtMs: sanitizeCapturedAtMs(raw.capturedAtMs),
      probeCoreDHash: sanitizeHex64(raw.probeCoreDHash),
      stageRectNorm: sanitizeStageRectNorm(raw.stageRectNorm),
      stageRectReliable: raw.stageRectReliable === true,
      probeLowMotion: raw.probeLowMotion === true,
      captureEpoch: Number.isSafeInteger(raw.captureEpoch) && raw.captureEpoch >= 0 ? raw.captureEpoch : 0,
    };
    const videoId = sanitizeText(raw.videoId, 40);
    if (videoId) purge.videoId = videoId;
    return purge;
  }

  function safeDisconnectPort(port) {
    try {
      port?.disconnect?.();
    } catch {
      // Port may already be disconnected by the browser or content script.
    }
  }

  function emptyWindowState(windowId) {
    return {
      callStatus: {
        inCall: false, captionsEnabled: false, panelOpened: false, callCode: '', callTitle: '',
        provider: 'meet', tabId: null, windowId, updatedAt: 0,
        presenting: false, adPlaying: false, stageSource: 'none', stageDimensions: null,
      },
      lastOwnerTabId: null,
      lastOwnerProvider: null,
      captions: [], captionGeneration: 0,
    };
  }

  function createBackgroundController(chromeApi) {
    const states = new Map();
    const panels = new Map();
    const stageSubscribedWindows = new Set();
    const enabledStageTabs = new Set();
    const stagePortsByTab = new Map();
    const localStorage = chromeApi?.storage?.local;
    const sessionStorage = chromeApi?.storage?.session ?? localStorage;
    const syncStorage = chromeApi?.storage?.sync;
    let hydration;
    let protectedStorage;
    let meetingScriptSetup;
    let workspaceTasks = Promise.resolve();

    async function restrictStorage(area) {
      await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    }

    function protectWorkspaceStorage() {
      protectedStorage ??= Promise.allSettled([
        restrictStorage(localStorage),
        restrictStorage(syncStorage),
      ]).then((results) => {
        if (results.every(({ status }) => status === 'fulfilled')) return;
        protectedStorage = undefined;
        throw new Error('Could not restrict workspace storage');
      });
      return protectedStorage;
    }

    function enqueueWorkspaceTask(task) {
      const pending = workspaceTasks.then(async () => {
        await protectWorkspaceStorage();
        return task();
      });
      workspaceTasks = pending.catch(() => {});
      return pending;
    }

    async function enableMeetingScripts() {
      await protectWorkspaceStorage();
      const ids = MEETING_SCRIPTS.map(({ id }) => id);
      const existing = await chromeApi.scripting.getRegisteredContentScripts({ ids });
      const missing = MEETING_SCRIPTS.filter(({ id }) => !existing.some((script) => script.id === id));
      if (!missing.length) return;
      await chromeApi.scripting.registerContentScripts(missing.map((script) => ({
        ...script, persistAcrossSessions: false, runAt: 'document_idle',
      })));
      for (const { matches, css, js } of missing) {
        // Restored tabs can finish loading before registration completes.
        const tabs = await chromeApi.tabs.query({ url: matches });
        await Promise.allSettled(tabs.map(async ({ id: tabId }) => {
          const target = { tabId };
          if (css) await chromeApi.scripting.insertCSS({ target, files: css });
          await chromeApi.scripting.executeScript({ target, files: js });
        }));
      }
    }

    function startMeetingScripts() {
      meetingScriptSetup ??= enableMeetingScripts().catch(() => { meetingScriptSetup = undefined; });
    }

    async function revokeMismatchedApproval(address) {
      const saved = await localStorage.get(WORKSPACE_TRUST_KEY);
      const approvedAddress = saved[WORKSPACE_TRUST_KEY] ?? null;
      if (!approvedAddress || approvedAddress === address) return approvedAddress;
      await localStorage.remove([WORKSPACE_TRUST_KEY, LEGACY_WORKSPACE_TRUST_KEY]);
      return null;
    }

    async function readWorkspaceSettings() {
      startMeetingScripts();
      const saved = await syncStorage.get(WORKSPACE_PREFERENCES_KEY);
      const preferences = readWorkspacePreferences(saved[WORKSPACE_PREFERENCES_KEY]);
      const approvedAddress = await revokeMismatchedApproval(preferences.url);
      return { ok: true, preferences, approvedAddress };
    }

    async function handleWorkspaceSettings(message) {
      if (message.type === 'SAVE_WORKSPACE_SETTINGS') {
        const target = readWorkspaceTarget(message.value?.url);
        if (!target) return { ok: false };
        await syncStorage.set({ [WORKSPACE_PREFERENCES_KEY]: {
          url: target.address, captionsOnly: message.value.captionsOnly === true,
        } });
      }
      const settings = await readWorkspaceSettings();
      if (message.type === 'APPROVE_WORKSPACE') {
        if (settings.preferences.captionsOnly || settings.preferences.url !== message.address) return { ok: false };
        await localStorage.set({ [WORKSPACE_TRUST_KEY]: message.address });
      }
      return message.type === 'GET_WORKSPACE_SETTINGS' ? settings : { ok: true };
    }

    function hydrateIfNeeded() {
      hydration ??= loadSnapshot();
      return hydration;
    }

    async function loadSnapshot() {
      if (!sessionStorage) return;
      try {
        const data = await sessionStorage.get([SESSION_STORAGE_KEY, LEGACY_SESSION_STORAGE_KEY]);
        const saved = data[SESSION_STORAGE_KEY] ?? data[LEGACY_SESSION_STORAGE_KEY];
        if (!saved) return;
        const entries = Array.isArray(saved.windows) ? saved.windows : [saved];
        for (const entry of entries) {
          const windowId = entry?.callStatus?.windowId;
          if (!Number.isInteger(windowId) || windowId < 0) continue;
          const state = emptyWindowState(windowId);
          state.callStatus = { ...state.callStatus, ...entry.callStatus };
          if (Number.isInteger(state.callStatus.tabId)) {
            state.lastOwnerTabId = state.callStatus.tabId;
            state.lastOwnerProvider = state.callStatus.provider;
          }
          state.captions = Array.isArray(entry.captions) ? entry.captions.slice(-MAX_CAPTION_HISTORY) : [];
          if (Number.isSafeInteger(entry.captionGeneration)) state.captionGeneration = entry.captionGeneration;
          states.set(windowId, state);
        }
        if (!Array.isArray(saved.windows)) persistSnapshot();
      } catch {
        // Storage can be unavailable in restricted contexts.
      }
    }

    function persistSnapshot() {
      const windows = Array.from(states.values(), ({ callStatus, captions, captionGeneration }) => ({
        callStatus: { ...callStatus },
        captions: captions.slice(-MAX_CAPTION_HISTORY),
        captionGeneration,
      }));
      void sessionStorage?.set({ [SESSION_STORAGE_KEY]: { windows } }).catch(() => {});
    }

    function broadcast(message) {
      const windowId = message.callStatus.windowId;
      for (const [port, subscribedWindow] of panels) {
        if (windowId !== subscribedWindow) continue;
        try { port.postMessage(message); } catch { panels.delete(port); }
      }
    }

    function fromSidePanel(sender, windowId) {
      return sender?.url === chromeApi.runtime.getURL('sidepanel.html') &&
        (!sender.tab || (sender.frameId === 0 && (windowId === undefined || sender.tab.windowId === windowId)));
    }

    function snapshot(windowId) {
      const state = states.get(windowId) ?? emptyWindowState(windowId);
      return { callStatus: { ...state.callStatus }, captions: state.captions.slice(), captionGeneration: state.captionGeneration };
    }

    function setTabStageCapture(tabId, enabled, force = false) {
      if (!Number.isInteger(tabId)) return;
      if (enabled) {
        enabledStageTabs.add(tabId);
        void chromeApi?.tabs?.sendMessage?.(tabId, { type: 'STAGE_CAPTURE_CONTROL', enabled: true }, { frameId: 0 })?.catch?.(() => {});
      } else if (enabledStageTabs.delete(tabId) || force) {
        void chromeApi?.tabs?.sendMessage?.(tabId, { type: 'STAGE_CAPTURE_CONTROL', enabled: false }, { frameId: 0 })?.catch?.(() => {});
      }
    }

    function hasPanelForWindow(windowId) {
      for (const subscribedWindow of panels.values()) {
        if (subscribedWindow === windowId) return true;
      }
      return false;
    }

    function connectPanel(port) {
      if (port.name === STAGE_PORT_NAME) {
        connectStageStream(port);
        return;
      }
      if (port.name !== 'keyleaf-meeting-panel' || !fromSidePanel(port.sender)) return;
      let subscribed = false;
      let subscribedWindowId = null;
      let disconnected = false;
      port.onDisconnect.addListener(() => {
        disconnected = true;
        panels.delete(port);
        if (subscribedWindowId !== null && !hasPanelForWindow(subscribedWindowId)) {
          stageSubscribedWindows.delete(subscribedWindowId);
          const state = states.get(subscribedWindowId);
          if (Number.isInteger(state?.callStatus?.tabId)) {
            setTabStageCapture(state.callStatus.tabId, false);
          }
        }
      });
      port.onMessage.addListener((message) => {
        const windowId = message?.windowId;
        if (subscribed || !Number.isInteger(windowId) || windowId < 0 || !fromSidePanel(port.sender, windowId)) return;
        subscribed = true;
        subscribedWindowId = windowId;
        void hydrateIfNeeded().then(() => {
          if (disconnected) return;
          panels.set(port, windowId);
          try { port.postMessage({ type: 'MEET_STATE', ...snapshot(windowId) }); } catch { panels.delete(port); }
        }).catch(() => {});
      });
    }

    function canTabEmitStagePurge(state, windowId, tabId, provider) {
      if (!state || !stageSubscribedWindows.has(windowId)) return false;
      const isActiveOwner = state.callStatus.tabId === tabId && state.callStatus.provider === provider;
      const isRecentOwner = state.lastOwnerTabId === tabId &&
        (state.lastOwnerProvider === provider || state.callStatus.provider === provider);
      return isActiveOwner || isRecentOwner;
    }

    function relayStagePurge(windowId, tabId, provider, rawPurge) {
      const state = states.get(windowId);
      if (!canTabEmitStagePurge(state, windowId, tabId, provider)) return false;
      const purge = sanitizeStagePurge(rawPurge, provider);
      if (!purge) return false;
      broadcast({ type: 'MEET_STAGE_PURGE', callStatus: { windowId }, purge });
      return true;
    }

    function handleStageStreamMessage(windowId, tabId, provider, message) {
      const state = states.get(windowId);
      if (!state) return;
      if (message.type === 'MEET_STAGE_PURGE') {
        relayStagePurge(windowId, tabId, provider, message.purge);
        return;
      }
      const sameTab = state.callStatus.tabId === tabId && state.callStatus.provider === provider;
      if (!sameTab || !state.callStatus.inCall || !stageSubscribedWindows.has(windowId)) return;
      if (message.type === 'MEET_STAGE_FRAME') {
        const frame = sanitizeStageFrame(message.frame, provider);
        if (frame) broadcast({ type: 'MEET_STAGE_FRAME', callStatus: { windowId }, frame });
      } else if (message.type === 'MEET_STAGE_HEARTBEAT') {
        const heartbeat = sanitizeStageHeartbeat(message.heartbeat, provider);
        if (heartbeat) broadcast({ type: 'MEET_STAGE_HEARTBEAT', callStatus: { windowId }, heartbeat });
      }
    }

    function isAuthorizedStagePort(windowId, tabId, provider) {
      if (!stageSubscribedWindows.has(windowId)) return false;
      const state = states.get(windowId);
      if (!state) return false;
      return state.callStatus.inCall &&
        state.callStatus.tabId === tabId &&
        state.callStatus.provider === provider;
    }

    function connectStageStream(port) {
      const provider = providerFromSender(port.sender, false);
      if (!provider) {
        safeDisconnectPort(port);
        return;
      }
      const { id: tabId, windowId } = port.sender.tab;
      if (!stageSubscribedWindows.has(windowId)) {
        safeDisconnectPort(port);
        return;
      }
      if (states.has(windowId) && !isAuthorizedStagePort(windowId, tabId, provider)) {
        safeDisconnectPort(port);
        return;
      }
      const previousPort = stagePortsByTab.get(tabId);
      if (previousPort && previousPort !== port) {
        safeDisconnectPort(previousPort);
      }
      stagePortsByTab.set(tabId, port);
      port.onDisconnect?.addListener?.(() => {
        if (stagePortsByTab.get(tabId) === port) {
          stagePortsByTab.delete(tabId);
        }
      });
      if (!states.has(windowId)) {
        void hydrateIfNeeded().then(() => {
          if (stagePortsByTab.get(tabId) === port && !isAuthorizedStagePort(windowId, tabId, provider)) {
            stagePortsByTab.delete(tabId);
            safeDisconnectPort(port);
          }
        }).catch(() => {
          safeDisconnectPort(port);
        });
      }
      port.onMessage?.addListener?.((message) => {
        if (!message || typeof message.type !== 'string') return;
        void hydrateIfNeeded()
          .then(() => handleStageStreamMessage(windowId, tabId, provider, message))
          .catch(() => {});
      });
    }

    function broadcastStatus(callStatus) {
      broadcast({ type: 'MEET_STATUS_SYNC', callStatus });
    }

    function clearCaptions(state) {
      state.captions = [];
      state.captionGeneration += 1;
      broadcast({
        type: 'MEET_CAPTIONS_CLEARED',
        callStatus: { windowId: state.callStatus.windowId },
        captionGeneration: state.captionGeneration,
      });
    }

    function resolveStageStatusFields(inCall, sameMeeting, message, previous) {
      if (!inCall) {
        return { presenting: false, adPlaying: false, stageSource: 'none', stageDimensions: null };
      }
      const presenting = typeof message.presenting === 'boolean'
        ? message.presenting
        : sameMeeting && Boolean(previous.presenting);
      const adPlaying = typeof message.adPlaying === 'boolean'
        ? message.adPlaying
        : sameMeeting && Boolean(previous.adPlaying);
      let stageSource = 'none';
      if (typeof message.stageSource === 'string') {
        stageSource = sanitizeStageSource(message.stageSource);
      } else if (sameMeeting) {
        stageSource = sanitizeStageSource(previous.stageSource);
      }
      let stageDimensions = null;
      if (message.stageDimensions !== undefined) {
        stageDimensions = sanitizeStageDimensions(message.stageDimensions);
      } else if (sameMeeting) {
        stageDimensions = previous.stageDimensions ?? null;
      }
      return { presenting, adPlaying, stageSource, stageDimensions };
    }

    function updateMeeting(state, message, sender, provider, openPanel) {
      const { id: tabId, windowId } = sender.tab;
      const previous = state.callStatus;
      const inCall = message.inCall === true;
      const callCode = sanitizeText(message.callCode, 40);
      const sameTab = previous.tabId === tabId && previous.provider === provider;
      const sameMeeting = previous.inCall && sameTab &&
        (!callCode || !previous.callCode || previous.callCode === callCode);
      if (inCall && !sameMeeting) {
        if (previous.inCall) broadcastStatus({ ...previous, inCall: false });
        if (Number.isInteger(previous.tabId) && previous.tabId !== tabId) {
          setTabStageCapture(previous.tabId, false);
        }
        clearCaptions(state);
      }
      const { presenting, adPlaying, stageSource, stageDimensions } =
        resolveStageStatusFields(inCall, sameMeeting, message, previous);
      state.callStatus = {
        inCall,
        captionsEnabled: inCall && (typeof message.captionsEnabled === 'boolean'
          ? message.captionsEnabled : sameMeeting && previous.captionsEnabled),
        panelOpened: openPanel || (sameTab && previous.panelOpened),
        callCode: callCode || (sameMeeting ? previous.callCode : ''),
        callTitle: sanitizeText(message.callTitle, 120) || (sameMeeting ? previous.callTitle : ''),
        provider, tabId, windowId, updatedAt: Date.now(),
        presenting, adPlaying, stageSource, stageDimensions,
      };
      state.lastOwnerTabId = tabId;
      state.lastOwnerProvider = provider;
      if (!inCall && sameTab) {
        setTabStageCapture(tabId, false);
      }
      states.set(windowId, state);
      persistSnapshot();
      broadcastStatus(state.callStatus);
    }

    function upsertCaptionLine(state, rawLine) {
      if (!rawLine || typeof rawLine !== 'object') return null;
      const text = sanitizeText(rawLine.text, 600);
      if (!text) return null;

      const speaker = sanitizeText(rawLine.speaker, 80) || 'Speaker';
      const lineId = sanitizeText(rawLine.lineId || rawLine.id, 80) || `line-${Date.now()}`;
      const callCode = state.callStatus.callCode;
      const timestampMs =
        typeof rawLine.timestampMs === 'number' && Number.isFinite(rawLine.timestampMs)
          ? rawLine.timestampMs
          : Date.now();

      const existingIdx = state.captions.findIndex((item) => item.lineId === lineId);
      const entry = {
        lineId,
        speaker,
        text,
        timestampMs,
        callCode,
        provider: state.callStatus.provider,
      };

      if (existingIdx >= 0) {
        const prev = state.captions[existingIdx];
        if (prev.text === entry.text && prev.speaker === entry.speaker) {
          return null;
        }
        state.captions[existingIdx] = {
          ...prev,
          speaker: entry.speaker,
          text: entry.text,
          updatedAtMs: timestampMs,
        };
      } else {
        const last = state.captions[state.captions.length - 1];
        if (
          last &&
          last.speaker === entry.speaker &&
          last.text === entry.text &&
          Math.abs(timestampMs - last.timestampMs) < DEDUPE_WINDOW_MS
        ) {
          return null;
        }
        state.captions.push(entry);
        if (state.captions.length > MAX_CAPTION_HISTORY) {
          state.captions.splice(0, state.captions.length - MAX_CAPTION_HISTORY);
        }
      }

      state.callStatus = {
        ...state.callStatus,
        inCall: true,
        captionsEnabled: true,
        callCode: callCode || state.callStatus.callCode,
        updatedAt: Date.now(),
      };
      persistSnapshot();
      return state.captions[existingIdx >= 0 ? existingIdx : state.captions.length - 1];
    }

    function openSidePanelFromSender(sender, message, sendResponse) {
      if (!chromeApi?.sidePanel?.open) {
        sendResponse({ ok: false, fallback: 'toolbar' });
        return false;
      }
      // Chrome requires this call in the same turn as the user's gesture.
      let opened;
      try {
        opened = chromeApi.sidePanel.open({ tabId: sender.tab.id });
      } catch {
        sendResponse({ ok: false, fallback: 'toolbar' });
        return false;
      }
      void Promise.resolve(opened).then(async () => {
        await hydrateIfNeeded();
        const state = states.get(sender.tab.windowId) ?? emptyWindowState(sender.tab.windowId);
        if (message.inCall === true || !state.callStatus.inCall || state.callStatus.tabId === sender.tab.id) {
          updateMeeting(state, message, sender, 'meet', true);
        }
        sendResponse({ ok: true, panelOpened: true });
      }).catch(() => sendResponse({ ok: false, fallback: 'toolbar' }));
      return true;
    }

    async function readPosition() {
      const data = await localStorage?.get([POSITION_KEY, LEGACY_POSITION_KEY]);
      const current = data?.[POSITION_KEY];
      if (current) return current;
      const previous = data?.[LEGACY_POSITION_KEY];
      if (previous) await localStorage.set({ [POSITION_KEY]: previous });
      return previous ?? null;
    }

    function handleMeetingContentMessage(message, sender, provider, sendResponse) {
      const { windowId, id: tabId, active } = sender.tab;
      void hydrateIfNeeded().then(() => {
        const state = states.get(windowId) ?? emptyWindowState(windowId);
        const sameTab = state.callStatus.tabId === tabId && state.callStatus.provider === provider;
        if (message.type === 'MEET_CAPTION_LINE') {
          const line = sameTab && state.callStatus.inCall ? upsertCaptionLine(state, message.line) : null;
          if (line) broadcast({ type: 'MEET_CAPTION_LINE', line, callStatus: state.callStatus });
          sendResponse({ ok: true, stored: Boolean(line) });
          return;
        }
        if (sameTab || (active === true && message.inCall === true)) {
          updateMeeting(state, message, sender, provider, false);
        }
        const ownsWindow = state.callStatus.tabId === tabId && state.callStatus.provider === provider;
        const stageCaptureEnabled = Boolean(
          ownsWindow && state.callStatus.inCall && stageSubscribedWindows.has(windowId),
        );
        if (stageCaptureEnabled) enabledStageTabs.add(tabId);
        else if (ownsWindow) enabledStageTabs.delete(tabId);
        sendResponse({
          ok: true,
          panelOpened: ownsWindow && state.callStatus.panelOpened,
          stageCaptureEnabled,
        });
      }).catch(() => sendResponse({ ok: false }));
      return true;
    }

    function handleStageSubscribeMessage(message, sender, sendResponse) {
      if (!Number.isInteger(message.windowId) || message.windowId < 0 || !fromSidePanel(sender, message.windowId)) {
        return false;
      }
      const windowId = message.windowId;
      if (message.enabled === true) stageSubscribedWindows.add(windowId);
      else stageSubscribedWindows.delete(windowId);
      void hydrateIfNeeded().then(() => {
        const state = states.get(windowId);
        const activeTabId = state?.callStatus?.tabId;
        const isStillSubscribed = stageSubscribedWindows.has(windowId);
        if (Number.isInteger(activeTabId)) {
          setTabStageCapture(activeTabId, isStillSubscribed && Boolean(state?.callStatus?.inCall));
        }
        sendResponse({ ok: true, enabled: isStillSubscribed });
      }).catch(() => sendResponse({ ok: false, enabled: stageSubscribedWindows.has(windowId) }));
      return true;
    }

    function handleRuntimeMessage(message, sender, sendResponse) {
      if (!message || typeof message.type !== 'string') return false;
      const endingOrPurge = (message.type === 'MEET_CALL_STATUS' && message.inCall === false) ||
        message.type === 'MEET_STAGE_PURGE';
      const provider = providerFromSender(sender, endingOrPurge);
      if (message.type === 'OPEN_SIDE_PANEL') {
        return provider === 'meet' && openSidePanelFromSender(sender, message, sendResponse);
      }
      if (message.type === 'GET_MEET_PILL_POSITION' && provider === 'meet') {
        void readPosition().then((position) => sendResponse({ ok: true, position }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }
      if (message.type === 'SET_MEET_PILL_POSITION' && provider === 'meet') {
        const { top, right } = message.position ?? {};
        if (![top, right].every((value) => Number.isFinite(value) && value >= 0 && value <= 100000)) return false;
        void localStorage?.set({ [POSITION_KEY]: { top, right } }).catch(() => {});
        return false;
      }
      if (message.type === 'MEET_STAGE_PURGE') {
        if (!provider) return false;
        const { windowId, id: tabId } = sender.tab;
        void hydrateIfNeeded().then(() => {
          sendResponse({ ok: relayStagePurge(windowId, tabId, provider, message.purge) });
        }).catch(() => sendResponse({ ok: false }));
        return true;
      }
      if (message.type === 'MEET_CAPTION_LINE' || message.type === 'MEET_CALL_STATUS') {
        return provider ? handleMeetingContentMessage(message, sender, provider, sendResponse) : false;
      }
      if (message.type === 'STAGE_CAPTURE_SUBSCRIBE') {
        return handleStageSubscribeMessage(message, sender, sendResponse);
      }
      if (['GET_WORKSPACE_SETTINGS', 'SAVE_WORKSPACE_SETTINGS', 'APPROVE_WORKSPACE'].includes(message.type)) {
        if (!fromSidePanel(sender)) return false;
        void enqueueWorkspaceTask(() => handleWorkspaceSettings(message))
          .then(sendResponse, () => sendResponse({ ok: false }));
        return true;
      }
      if (message.type === 'GET_MEET_STATE' || message.type === 'CLEAR_MEET_CAPTIONS') {
        if (!Number.isInteger(message.windowId) || message.windowId < 0 || !fromSidePanel(sender, message.windowId)) return false;
        void hydrateIfNeeded().then(() => {
          const state = states.get(message.windowId) ?? emptyWindowState(message.windowId);
          if (message.type === 'CLEAR_MEET_CAPTIONS') {
            clearCaptions(state);
            persistSnapshot();
          }
          sendResponse({ ok: true, ...snapshot(message.windowId) });
        }).catch(() => sendResponse({ ok: false }));
        return true;
      }
      return false;
    }

    function configureExtension() {
      // Schedule both restrictions before starting any asynchronous settings work.
      void protectWorkspaceStorage().catch(() => {});
      startMeetingScripts();
      void chromeApi?.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
      void enqueueWorkspaceTask(readWorkspaceSettings).catch(() => {});
    }

    function refreshMeetingTab(tabId) {
      void chromeApi?.tabs?.sendMessage?.(tabId, { type: 'REFRESH_MEET_CALL_STATUS' }, { frameId: 0 }).catch(() => {});
    }

    function install() {
      configureExtension();
      chromeApi?.runtime?.onInstalled?.addListener(configureExtension);
      chromeApi?.runtime?.onStartup?.addListener(configureExtension);
      chromeApi?.runtime?.onMessage?.addListener(handleRuntimeMessage);
      chromeApi?.runtime?.onConnect?.addListener(connectPanel);
      chromeApi?.storage?.onChanged?.addListener((changes, area) => {
        const change = changes[WORKSPACE_PREFERENCES_KEY];
        if (area !== 'sync' || !change) return;
        const before = readWorkspacePreferences(change.oldValue).url;
        const after = readWorkspacePreferences(change.newValue).url;
        if (before !== after) void enqueueWorkspaceTask(() => revokeMismatchedApproval(after)).catch(() => {});
      });
      function findStateForTab(tabId, preferredWindowId) {
        if (Number.isInteger(preferredWindowId) && states.has(preferredWindowId)) {
          return states.get(preferredWindowId);
        }
        if (!Number.isInteger(tabId)) return undefined;
        for (const candidate of states.values()) {
          if (candidate.callStatus.tabId === tabId) return candidate;
        }
        return undefined;
      }

      function endMeetingSync(tabId, { windowId, oldWindowId } = {}) {
        const state = findStateForTab(tabId, windowId ?? oldWindowId);
        if (!state?.callStatus.inCall || state.callStatus.tabId !== tabId) return;
        setTabStageCapture(tabId, false);
        state.lastOwnerTabId = tabId;
        state.lastOwnerProvider = state.callStatus.provider;
        state.callStatus = {
          ...state.callStatus,
          inCall: false,
          captionsEnabled: false,
          panelOpened: false,
          tabId: null,
          presenting: false,
          adPlaying: false,
          stageSource: 'none',
          stageDimensions: null,
          updatedAt: Date.now(),
        };
        persistSnapshot();
        broadcastStatus(state.callStatus);
      }

      const endMeeting = (tabId, tabOrInfo = {}) => {
        void hydrateIfNeeded()
          .then(() => endMeetingSync(tabId, tabOrInfo))
          .catch(() => {});
      };

      function handleYouTubeUrlUpdate(tabId, nextUrl, tab) {
        const state = findStateForTab(tabId, tab?.windowId);
        if (!state?.callStatus?.inCall || state.callStatus.tabId !== tabId || state.callStatus.provider !== 'youtube') {
          return;
        }
        const parsed = parseYouTubeUrl(nextUrl);
        const winId = state.callStatus.windowId;
        if (!parsed.isWatchOrLive) {
          broadcast({
            type: 'MEET_STAGE_PURGE',
            callStatus: { windowId: winId },
            purge: buildStagePurgePayload('youtube', 'session_ended'),
          });
          endMeetingSync(tabId, { windowId: winId });
        } else if (state.callStatus.callCode && parsed.videoId && parsed.videoId !== state.callStatus.callCode) {
          broadcast({
            type: 'MEET_STAGE_PURGE',
            callStatus: { windowId: winId },
            purge: buildStagePurgePayload('youtube', 'video_switched', parsed.videoId),
          });
        }
      }

      chromeApi?.tabs?.onRemoved?.addListener(endMeeting);
      chromeApi?.tabs?.onDetached?.addListener(endMeeting);
      chromeApi?.tabs?.onAttached?.addListener(refreshMeetingTab);
      chromeApi?.tabs?.onActivated?.addListener(({ tabId, windowId }) => {
        const state = states.get(windowId);
        if (Number.isInteger(state?.callStatus?.tabId) &&
            state.callStatus.tabId !== tabId &&
            enabledStageTabs.has(state.callStatus.tabId)) {
          setTabStageCapture(state.callStatus.tabId, false);
        }
        refreshMeetingTab(tabId);
      });
      chromeApi?.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
        const isLoading = changeInfo.status === 'loading';
        const nextUrl = typeof changeInfo.url === 'string' ? changeInfo.url : null;
        if (!isLoading && !nextUrl) return;
        void hydrateIfNeeded()
          .then(() => {
            if (nextUrl) {
              handleYouTubeUrlUpdate(tabId, nextUrl, tab);
            }
            if (isLoading) {
              endMeetingSync(tabId, tab);
            }
          })
          .catch(() => {});
      });
      chromeApi?.windows?.onRemoved?.addListener((windowId) => {
        stageSubscribedWindows.delete(windowId);
        void hydrateIfNeeded().then(() => {
          const state = states.get(windowId);
          if (Number.isInteger(state?.callStatus?.tabId)) {
            enabledStageTabs.delete(state.callStatus.tabId);
          }
          if (states.delete(windowId)) persistSnapshot();
        }).catch(() => {});
      });
    }

    return { install, handleRuntimeMessage };
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.__KeyleafCreateBackgroundController = createBackgroundController;
    globalThis.__KeyleafMeetingScripts = MEETING_SCRIPTS;
    if (globalThis.chrome?.runtime) createBackgroundController(globalThis.chrome).install();
  }
})();
