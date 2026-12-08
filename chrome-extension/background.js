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

  function meetingProvider(value) {
    return value === 'zoom' || value === 'teams' ? value : 'meet';
  }

  function createBackgroundController(chromeApi) {
    let hydration;
    const state = {
      callStatus: {
        inCall: false,
        captionsEnabled: false,
        panelOpened: false,
        callCode: '',
        callTitle: '',
        provider: 'meet',
        tabId: null,
        windowId: null,
        updatedAt: 0,
      },
      captions: [],
    };

    function getSessionArea() {
      if (chromeApi && chromeApi.storage) {
        return chromeApi.storage.session || chromeApi.storage.local || null;
      }
      return null;
    }

    function hydrateIfNeeded() {
      hydration ??= loadSnapshot();
      return hydration;
    }

    async function loadSnapshot() {
      const store = getSessionArea();
      if (!store || typeof store.get !== 'function') return;
      try {
        const primaryResult = await store.get(SESSION_STORAGE_KEY);
        let saved = primaryResult && primaryResult[SESSION_STORAGE_KEY];
        let migratedFromLegacy = false;
        if (!saved || typeof saved !== 'object') {
          const legacyResult = await store.get(LEGACY_SESSION_STORAGE_KEY);
          const legacySaved = legacyResult && legacyResult[LEGACY_SESSION_STORAGE_KEY];
          if (legacySaved && typeof legacySaved === 'object') {
            saved = legacySaved;
            migratedFromLegacy = true;
          }
        }
        if (saved && typeof saved === 'object') {
          if (saved.callStatus && typeof saved.callStatus === 'object') {
            state.callStatus = { ...state.callStatus, ...saved.callStatus };
          }
          if (Array.isArray(saved.captions) && state.captions.length === 0) {
            state.captions = saved.captions.slice(-MAX_CAPTION_HISTORY);
          }
          if (migratedFromLegacy) {
            persistSnapshot();
          }
        }
      } catch {
        // Ignore storage read unavailability in restricted contexts.
      }
    }

    function persistSnapshot() {
      const store = getSessionArea();
      if (!store || typeof store.set !== 'function') return;
      try {
        const snapshot = {
          callStatus: { ...state.callStatus },
          captions: state.captions.slice(-MAX_CAPTION_HISTORY),
        };
        const maybePromise = store.set({ [SESSION_STORAGE_KEY]: snapshot });
        if (maybePromise && typeof maybePromise.catch === 'function') {
          maybePromise.catch(() => {});
        }
      } catch {
        // Ignore storage write errors.
      }
    }

    function broadcastToExtensionViews(message) {
      if (!chromeApi || !chromeApi.runtime || typeof chromeApi.runtime.sendMessage !== 'function') {
        return;
      }
      try {
        const pending = chromeApi.runtime.sendMessage(message);
        if (pending && typeof pending.catch === 'function') {
          pending.catch(() => {});
        }
      } catch {
        // Receiving end may not be open yet; safe to ignore.
      }
    }

    function clearForNewMeeting(tabId, provider, code, windowId) {
      const previous = state.callStatus;
      if (previous.inCall && previous.tabId === tabId && previous.provider === provider &&
          (!code || !previous.callCode || code === previous.callCode)) return;
      if (previous.inCall) broadcastToExtensionViews({ type: 'MEET_STATUS_SYNC', callStatus: { ...previous, inCall: false } });
      state.captions = [];
      state.callStatus = { ...previous, panelOpened: previous.tabId === tabId && previous.panelOpened };
      broadcastToExtensionViews({ type: 'MEET_CAPTIONS_CLEARED', callStatus: { windowId } });
    }

    function configureSidePanelBehavior() {
      if (
        !chromeApi ||
        !chromeApi.sidePanel ||
        typeof chromeApi.sidePanel.setPanelBehavior !== 'function'
      ) {
        return;
      }
      try {
        const pending = chromeApi.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
        if (pending && typeof pending.catch === 'function') {
          pending.catch(() => {});
        }
      } catch {
        // Ignore on older browser builds.
      }
    }

    function upsertCaptionLine(rawLine, senderTabId) {
      if (!rawLine || typeof rawLine !== 'object') return null;
      const text = sanitizeText(rawLine.text, 600);
      if (!text) return null;

      const speaker = sanitizeText(rawLine.speaker, 80) || 'Speaker';
      const lineId = sanitizeText(rawLine.lineId || rawLine.id, 80) || `line-${Date.now()}`;
      const callCode = sanitizeText(rawLine.callCode, 40) || state.callStatus.callCode || '';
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
        tabId: senderTabId ?? state.callStatus.tabId,
        updatedAt: Date.now(),
      };
      persistSnapshot();
      return state.captions[existingIdx >= 0 ? existingIdx : state.captions.length - 1];
    }

    function openSidePanelFromSender(sender, message, sendResponse) {
      const tabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
      const windowId =
        sender && sender.tab && typeof sender.tab.windowId === 'number'
          ? sender.tab.windowId
          : null;

      if (!chromeApi || !chromeApi.sidePanel || typeof chromeApi.sidePanel.open !== 'function') {
        sendResponse({ ok: false, fallback: 'toolbar' });
        return false;
      }

      // Invoke sidePanel.open synchronously inside onMessage to preserve Chrome's user gesture.
      const target = tabId !== null ? { tabId } : windowId !== null ? { windowId } : null;
      if (!target) {
        sendResponse({ ok: false, fallback: 'toolbar' });
        return false;
      }

      let openPromise;
      try {
        openPromise = chromeApi.sidePanel.open(target);
      } catch {
        sendResponse({ ok: false, fallback: 'toolbar' });
        return false;
      }

      const callCode = sanitizeText(message.callCode, 40);
      Promise.resolve(openPromise)
        .then(async () => {
          await hydrateIfNeeded();
          const provider = meetingProvider(message.provider);
          const sameMeeting = state.callStatus.inCall && state.callStatus.tabId === tabId && state.callStatus.provider === provider &&
            (!callCode || state.callStatus.callCode === callCode);
          clearForNewMeeting(tabId, provider, callCode, windowId);
          state.callStatus = {
            ...state.callStatus, provider, inCall: message.inCall !== false, panelOpened: true,
            captionsEnabled: sameMeeting && state.callStatus.captionsEnabled,
            callCode: callCode || (sameMeeting ? state.callStatus.callCode : ''),
            callTitle: sanitizeText(message.callTitle, 120) || (sameMeeting ? state.callStatus.callTitle : ''),
            tabId, windowId, updatedAt: Date.now(),
          };
          persistSnapshot();
          broadcastToExtensionViews({
            type: 'MEET_STATUS_SYNC',
            callStatus: { ...state.callStatus },
          });
          sendResponse({ ok: true, panelOpened: true });
        })
        .catch(() => {
          sendResponse({ ok: false, fallback: 'toolbar' });
        });

      return true;
    }

    function handleRuntimeMessage(message, sender, sendResponse) {
      if (!message || typeof message.type !== 'string') {
        return false;
      }

      if (message.type === 'OPEN_SIDE_PANEL') {
        return openSidePanelFromSender(sender, message, sendResponse);
      }

      if (message.type === 'MEET_CAPTION_LINE') {
        const senderTabId =
          sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
        const rawPayload = message.line && typeof message.line === 'object' ? message.line : message;
        void hydrateIfNeeded().then(() => {
          if (senderTabId === null || !state.callStatus.inCall || state.callStatus.tabId !== senderTabId ||
              state.callStatus.provider !== meetingProvider(message.provider)) {
            sendResponse({ ok: true, stored: false });
            return;
          }
          const updated = upsertCaptionLine(rawPayload, senderTabId);
          if (updated) {
            broadcastToExtensionViews({
              type: 'MEET_CAPTION_LINE',
              line: updated,
              callStatus: { ...state.callStatus },
            });
          }
          sendResponse({ ok: true, stored: Boolean(updated) });
        });
        return true;
      }

      if (message.type === 'MEET_CALL_STATUS') {
        const senderTabId =
          sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
        void hydrateIfNeeded().then(() => {
          const inCall = Boolean(message.inCall);
          const otherTab = state.callStatus.tabId !== senderTabId;
          if (senderTabId === null || (otherTab && (!inCall || (state.callStatus.inCall && sender.tab.active === false)))) {
            sendResponse({ ok: true, panelOpened: false });
            return;
          }
          const provider = meetingProvider(message.provider);
          const callCode = sanitizeText(message.callCode, 40);
          if (inCall) clearForNewMeeting(senderTabId, provider, callCode, sender.tab.windowId ?? null);
          state.callStatus = {
            ...state.callStatus,
            inCall,
            captionsEnabled:
              typeof message.captionsEnabled === 'boolean'
                ? message.captionsEnabled
                : state.callStatus.captionsEnabled,
            provider,
            callCode,
            callTitle: sanitizeText(message.callTitle, 120),
            tabId: senderTabId ?? state.callStatus.tabId,
            windowId: sender.tab.windowId ?? null,
            updatedAt: Date.now(),
          };
          persistSnapshot();
          broadcastToExtensionViews({
            type: 'MEET_STATUS_SYNC',
            callStatus: { ...state.callStatus },
          });
          sendResponse({ ok: true, panelOpened: state.callStatus.panelOpened });
        });
        return true;
      }

      if (message.type === 'GET_MEET_STATE') {
        void hydrateIfNeeded().then(() => {
          sendResponse({
            ok: true,
            callStatus: { ...state.callStatus },
            captions: state.captions.slice(),
          });
        });
        return true;
      }

      if (message.type === 'CLEAR_MEET_CAPTIONS') {
        void hydrateIfNeeded().then(() => {
          if (state.callStatus.windowId !== null && message.windowId !== state.callStatus.windowId) {
            sendResponse({ ok: false });
            return;
          }
          state.captions = [];
          persistSnapshot();
          broadcastToExtensionViews({
            type: 'MEET_CAPTIONS_CLEARED',
            callStatus: { ...state.callStatus },
          });
          sendResponse({ ok: true });
        });
        return true;
      }

      return false;
    }

    function install() {
      configureSidePanelBehavior();
      if (chromeApi && chromeApi.runtime) {
        if (chromeApi.runtime.onInstalled && typeof chromeApi.runtime.onInstalled.addListener === 'function') {
          chromeApi.runtime.onInstalled.addListener(() => {
            configureSidePanelBehavior();
          });
        }
        if (chromeApi.runtime.onStartup && typeof chromeApi.runtime.onStartup.addListener === 'function') {
          chromeApi.runtime.onStartup.addListener(() => {
            configureSidePanelBehavior();
          });
        }
        if (chromeApi.runtime.onMessage && typeof chromeApi.runtime.onMessage.addListener === 'function') {
          chromeApi.runtime.onMessage.addListener(handleRuntimeMessage);
        }
      }
      const endMeeting = (tabId) => {
        void hydrateIfNeeded().then(() => {
          if (state.callStatus.tabId !== tabId || !state.callStatus.inCall) return;
          state.callStatus = { ...state.callStatus, inCall: false, captionsEnabled: false, panelOpened: false, tabId: null, updatedAt: Date.now() };
          persistSnapshot();
          broadcastToExtensionViews({ type: 'MEET_STATUS_SYNC', callStatus: { ...state.callStatus } });
        });
      };
      chromeApi?.tabs?.onRemoved?.addListener(endMeeting);
      chromeApi?.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
        if (changeInfo.status === 'loading') endMeeting(tabId);
      });
    }

    return {
      install,
      handleRuntimeMessage,
      getState: () => ({
        callStatus: { ...state.callStatus },
        captions: state.captions.slice(),
      }),
    };
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.__KeyleafCreateBackgroundController = createBackgroundController;
    if (globalThis.chrome && globalThis.chrome.runtime) {
      createBackgroundController(globalThis.chrome).install();
    }
  }
})();
