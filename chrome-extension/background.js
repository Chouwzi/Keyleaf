if (typeof importScripts === 'function') importScripts('workspace-config.js');

(() => {
  'use strict';

  const MAX_CAPTION_HISTORY = 80;
  const DEDUPE_WINDOW_MS = 8000;
  const SESSION_STORAGE_KEY = 'keyleaf_meet_state_v1';
  const LEGACY_SESSION_STORAGE_KEY = 'voicenote_meet_state_v1';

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
    { id: 'keyleaf-google-meet', matches: ['https://meet.google.com/*'], js: ['meet-content.js'], css: ['meet-content.css'] },
    {
      id: 'keyleaf-zoom-teams',
      matches: ['https://*.zoom.us/wc/*', 'https://teams.microsoft.com/*', 'https://teams.live.com/*', 'https://teams.cloud.microsoft/*'],
      js: ['meeting-captions.js'],
    },
  ];

  function providerFromSender(sender, endingCall) {
    if (sender?.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
        !Number.isInteger(sender.tab?.windowId) || sender.tab.windowId < 0) return null;
    try {
      const url = new URL(sender.url);
      if (url.protocol !== 'https:') return null;
      const { hostname, pathname } = url;
      if (hostname === 'meet.google.com') return 'meet';
      if (['teams.microsoft.com', 'teams.live.com', 'teams.cloud.microsoft'].includes(hostname)) return 'teams';
      if (hostname === 'zoom.us' || hostname.endsWith('.zoom.us')) {
        const zoomRoute = endingCall ? /^\/wc(?:\/|$)/ : /^\/wc\/(?:join\/)?\d+(?:\/|$)/;
        if (zoomRoute.test(pathname)) return 'zoom';
      }
    } catch {
      return null;
    }
    return null;
  }

  function emptyWindowState(windowId) {
    return {
      callStatus: {
        inCall: false, captionsEnabled: false, panelOpened: false, callCode: '', callTitle: '',
        provider: 'meet', tabId: null, windowId, updatedAt: 0,
      },
      captions: [], captionGeneration: 0,
    };
  }

  function createBackgroundController(chromeApi) {
    const states = new Map();
    const panels = new Map();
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

    function connectPanel(port) {
      if (port.name !== 'keyleaf-meeting-panel' || !fromSidePanel(port.sender)) return;
      let subscribed = false;
      let disconnected = false;
      port.onDisconnect.addListener(() => { disconnected = true; panels.delete(port); });
      port.onMessage.addListener((message) => {
        const windowId = message?.windowId;
        if (subscribed || !Number.isInteger(windowId) || windowId < 0 || !fromSidePanel(port.sender, windowId)) return;
        subscribed = true;
        void hydrateIfNeeded().then(() => {
          if (disconnected) return;
          panels.set(port, windowId);
          try { port.postMessage({ type: 'MEET_STATE', ...snapshot(windowId) }); } catch { panels.delete(port); }
        });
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
        clearCaptions(state);
      }
      state.callStatus = {
        inCall,
        captionsEnabled: inCall && (typeof message.captionsEnabled === 'boolean'
          ? message.captionsEnabled : sameMeeting && previous.captionsEnabled),
        panelOpened: openPanel || (sameTab && previous.panelOpened),
        callCode: callCode || (sameMeeting ? previous.callCode : ''),
        callTitle: sanitizeText(message.callTitle, 120) || (sameMeeting ? previous.callTitle : ''),
        provider, tabId, windowId, updatedAt: Date.now(),
      };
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

    function handleRuntimeMessage(message, sender, sendResponse) {
      if (!message || typeof message.type !== 'string') return false;
      const endingCall = message.type === 'MEET_CALL_STATUS' && message.inCall === false;
      const provider = providerFromSender(sender, endingCall);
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
      if (message.type === 'MEET_CAPTION_LINE' || message.type === 'MEET_CALL_STATUS') {
        if (!provider) return false;
        const { windowId, id: tabId, active } = sender.tab;
        void hydrateIfNeeded().then(() => {
          const state = states.get(windowId) ?? emptyWindowState(windowId);
          const sameTab = state.callStatus.tabId === tabId && state.callStatus.provider === provider;
          if (message.type === 'MEET_CAPTION_LINE') {
            const line = sameTab && state.callStatus.inCall ? upsertCaptionLine(state, message.line) : null;
            if (line) broadcast({ type: 'MEET_CAPTION_LINE', line, callStatus: state.callStatus });
            sendResponse({ ok: true, stored: Boolean(line) });
          } else {
            if (sameTab || (active === true && message.inCall === true)) {
              updateMeeting(state, message, sender, provider, false);
            }
            sendResponse({ ok: true, panelOpened: sameTab && state.callStatus.panelOpened });
          }
        });
        return true;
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
        });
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
      const endMeeting = (tabId, { windowId, oldWindowId } = {}) => {
        void hydrateIfNeeded().then(() => {
          const state = states.get(windowId ?? oldWindowId);
          if (!state?.callStatus.inCall || state.callStatus.tabId !== tabId) return;
          state.callStatus = { ...state.callStatus, inCall: false, captionsEnabled: false, panelOpened: false, tabId: null, updatedAt: Date.now() };
          persistSnapshot();
          broadcastStatus(state.callStatus);
        });
      };
      chromeApi?.tabs?.onRemoved?.addListener(endMeeting);
      chromeApi?.tabs?.onDetached?.addListener(endMeeting);
      chromeApi?.tabs?.onAttached?.addListener(refreshMeetingTab);
      chromeApi?.tabs?.onActivated?.addListener(({ tabId }) => refreshMeetingTab(tabId));
      chromeApi?.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
        if (changeInfo.status === 'loading') endMeeting(tabId, tab);
      });
      chromeApi?.windows?.onRemoved?.addListener((windowId) => {
        void hydrateIfNeeded().then(() => {
          if (states.delete(windowId)) persistSnapshot();
        });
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
