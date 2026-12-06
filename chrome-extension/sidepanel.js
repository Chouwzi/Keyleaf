(() => {
  'use strict';

  const WORKSPACE_ORIGIN = 'http://127.0.0.1:5173';
  const WORKSPACE_URL = `${WORKSPACE_ORIGIN}/?live=1&meet=1`;
  const THEME_STORAGE_KEY = 'keyleaf_sidepanel_theme_v1';
  const LEGACY_THEME_STORAGE_KEY = 'voicenote_sidepanel_theme_v1';
  const POLL_INTERVAL_MS = 4000;

  async function readThemeWithLegacyFallback(storageArea) {
    if (!storageArea || typeof storageArea.get !== 'function') {
      return null;
    }
    const primaryRes = await Promise.resolve(storageArea.get(THEME_STORAGE_KEY));
    const primary = primaryRes && primaryRes[THEME_STORAGE_KEY];
    if (primary === 'dark' || primary === 'light') {
      return primary;
    }
    const legacyRes = await Promise.resolve(storageArea.get(LEGACY_THEME_STORAGE_KEY));
    const legacy = legacyRes && legacyRes[LEGACY_THEME_STORAGE_KEY];
    if (legacy === 'dark' || legacy === 'light') {
      return legacy;
    }
    return null;
  }

  function formatClockTime(timestampMs) {
    try {
      const date = new Date(timestampMs || Date.now());
      const hh = String(date.getHours()).padStart(2, '0');
      const mm = String(date.getMinutes()).padStart(2, '0');
      const ss = String(date.getSeconds()).padStart(2, '0');
      return `${hh}:${mm}:${ss}`;
    } catch {
      return '';
    }
  }

  async function probeWorkspaceReachable(fetchImpl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2200);
    try {
      const response = await fetchImpl(WORKSPACE_URL, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      return Boolean(response && response.ok);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  function formatCaptionsForCopy(captions) {
    return captions
      .map((item) => `[${formatClockTime(item.timestampMs)}] ${item.speaker}: ${item.text}`)
      .join('\n');
  }

  function initSidePanel() {
    if (typeof document === 'undefined') return;

    const chromeApi = globalThis.chrome;
    const htmlEl = document.documentElement;
    const callBadgeEl = document.getElementById('vn-call-badge');
    const toggleCaptionsBtn = document.getElementById('vn-toggle-captions-btn');
    const captionsDotEl = document.getElementById('vn-captions-dot');
    const reloadBtn = document.getElementById('vn-reload-btn');
    const themeBtn = document.getElementById('vn-theme-btn');
    const iconMoon = document.getElementById('vn-icon-moon');
    const iconSun = document.getElementById('vn-icon-sun');
    const openTabBtn = document.getElementById('vn-open-tab-btn');
    const offlineOpenTabBtn = document.getElementById('vn-offline-open-tab-btn');
    const frameEl = document.getElementById('vn-workspace-frame');
    const offlineSection = document.getElementById('vn-offline-card');
    const offlineDescEl = document.getElementById('vn-offline-desc');
    const retryBtn = document.getElementById('vn-retry-btn');
    const copyCmdBtn = document.getElementById('vn-copy-cmd-btn');
    const devCmdEl = document.getElementById('vn-dev-cmd');
    const captionsDrawer = document.getElementById('vn-captions-drawer');
    const captionsCountEl = document.getElementById('vn-captions-count');
    const captionsListEl = document.getElementById('vn-captions-list');
    const captionsEmptyEl = document.getElementById('vn-captions-empty');
    const copyCaptionsBtn = document.getElementById('vn-copy-captions-btn');
    const clearCaptionsBtn = document.getElementById('vn-clear-captions-btn');

    let currentTheme =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';
    let workspaceConnected = false;
    let checkingConnection = false;
    let drawerOpen = false;
    let autoOpenedOnFirstCaption = false;
    const captionsById = new Map();
    const captionDomNodes = new Map();

    function applyTheme(theme) {
      currentTheme = theme === 'dark' ? 'dark' : 'light';
      htmlEl.setAttribute('data-theme', currentTheme);
      const isDark = currentTheme === 'dark';
      if (iconMoon) iconMoon.hidden = isDark;
      if (iconSun) iconSun.hidden = !isDark;
      if (themeBtn) {
        themeBtn.setAttribute(
          'aria-label',
          isDark ? 'Switch to light mode' : 'Switch to dark mode',
        );
      }
      if (chromeApi && chromeApi.storage && chromeApi.storage.local) {
        try {
          const p = chromeApi.storage.local.set({ [THEME_STORAGE_KEY]: currentTheme });
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          // Ignore storage error.
        }
      }
    }

    if (chromeApi && chromeApi.storage && chromeApi.storage.local) {
      try {
        void readThemeWithLegacyFallback(chromeApi.storage.local)
          .then((saved) => {
            if (saved === 'dark' || saved === 'light') {
              applyTheme(saved);
            } else {
              applyTheme(currentTheme);
            }
          })
          .catch(() => applyTheme(currentTheme));
      } catch {
        applyTheme(currentTheme);
      }
    } else {
      applyTheme(currentTheme);
    }

    function setDrawerOpen(nextOpen) {
      drawerOpen = Boolean(nextOpen);
      if (captionsDrawer) captionsDrawer.hidden = !drawerOpen;
      if (toggleCaptionsBtn) {
        toggleCaptionsBtn.setAttribute('aria-expanded', drawerOpen ? 'true' : 'false');
      }
    }

    function updateCallBadge(callStatus) {
      if (!callBadgeEl || !callStatus) return;
      if (callStatus.inCall && callStatus.callCode) {
        callBadgeEl.textContent = `Active call ${callStatus.callCode}`;
      } else if (callStatus.inCall) {
        callBadgeEl.textContent = 'Active Google Meet call';
      } else {
        callBadgeEl.textContent = 'Google Meet';
      }
    }

    function forwardCaptionToWorkspaceFrame(line) {
      if (!workspaceConnected || !frameEl || !frameEl.contentWindow) return;
      try {
        frameEl.contentWindow.postMessage(
          {
            source: 'keyleaf-meet-extension',
            type: 'MEET_CAPTION_LINE',
            line,
          },
          WORKSPACE_ORIGIN,
        );
      } catch {
        // Ignore cross-frame post error while frame navigates.
      }
    }

    function updateCaptionsHeaderMeta() {
      const count = captionsById.size;
      if (captionsDotEl) {
        captionsDotEl.hidden = count === 0;
      }
      if (captionsEmptyEl) {
        captionsEmptyEl.hidden = count > 0;
      }
      if (captionsCountEl) {
        if (count === 0) {
          captionsCountEl.textContent = 'Waiting for captions';
        } else if (count === 1) {
          captionsCountEl.textContent = '1 speaker line';
        } else {
          captionsCountEl.textContent = `${count} speaker lines`;
        }
      }
    }

    function renderOrUpdateCaptionLine(line, shouldScroll = true) {
      if (!line || !line.lineId || !line.text || !captionsListEl) return;

      const wasNearBottom =
        captionsListEl.scrollHeight - captionsListEl.scrollTop - captionsListEl.clientHeight < 36;

      captionsById.set(line.lineId, line);
      let row = captionDomNodes.get(line.lineId);

      if (!row) {
        row = document.createElement('article');
        row.className = 'vn-sp-caption-item';

        const meta = document.createElement('div');
        meta.className = 'vn-sp-caption-meta';

        const speakerEl = document.createElement('span');
        speakerEl.className = 'vn-sp-caption-speaker';
        speakerEl.dataset.role = 'speaker';

        const timeEl = document.createElement('time');
        timeEl.className = 'vn-sp-caption-time tabular-nums';
        timeEl.dataset.role = 'time';

        meta.append(speakerEl, timeEl);

        const textEl = document.createElement('div');
        textEl.className = 'vn-sp-caption-text';
        textEl.setAttribute('data-lecture-content', 'true');
        textEl.dataset.role = 'text';

        row.append(meta, textEl);
        captionDomNodes.set(line.lineId, row);
        captionsListEl.appendChild(row);
      }

      const speakerNode = row.querySelector('[data-role="speaker"]');
      const timeNode = row.querySelector('[data-role="time"]');
      const textNode = row.querySelector('[data-role="text"]');

      if (speakerNode) speakerNode.textContent = line.speaker || 'Speaker';
      if (timeNode) timeNode.textContent = formatClockTime(line.timestampMs);
      if (textNode) textNode.textContent = line.text;

      updateCaptionsHeaderMeta();

      if (!autoOpenedOnFirstCaption) {
        autoOpenedOnFirstCaption = true;
        setDrawerOpen(true);
      }

      if (shouldScroll && wasNearBottom) {
        captionsListEl.scrollTop = captionsListEl.scrollHeight;
      }
    }

    function clearRenderedCaptions() {
      captionsById.clear();
      for (const node of captionDomNodes.values()) {
        node.remove();
      }
      captionDomNodes.clear();
      updateCaptionsHeaderMeta();
    }

    async function checkAndConnectWorkspace(manualTrigger = false) {
      if (checkingConnection) return;
      checkingConnection = true;
      if (manualTrigger && retryBtn) {
        retryBtn.textContent = 'Checking...';
      }

      const reachable = await probeWorkspaceReachable(globalThis.fetch.bind(globalThis));
      checkingConnection = false;

      if (retryBtn) {
        retryBtn.textContent = 'Retry Connection';
      }

      if (reachable) {
        if (!workspaceConnected) {
          workspaceConnected = true;
          if (frameEl && frameEl.getAttribute('src') !== WORKSPACE_URL) {
            frameEl.setAttribute('src', WORKSPACE_URL);
          }
        }
        if (frameEl) frameEl.hidden = false;
        if (offlineSection) offlineSection.hidden = true;
      } else {
        workspaceConnected = false;
        if (frameEl) frameEl.hidden = true;
        if (offlineSection) offlineSection.hidden = false;
        if (offlineDescEl) {
          offlineDescEl.textContent =
            'Run the local Keyleaf workspace on port 5173, then reconnect below.';
        }
      }
    }

    function openFullWorkspaceTab() {
      if (chromeApi && chromeApi.tabs && typeof chromeApi.tabs.create === 'function') {
        chromeApi.tabs.create({ url: WORKSPACE_URL });
      } else {
        window.open(WORKSPACE_URL, '_blank', 'noopener,noreferrer');
      }
    }

    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        applyTheme(currentTheme === 'dark' ? 'light' : 'dark');
      });
    }

    if (toggleCaptionsBtn) {
      toggleCaptionsBtn.addEventListener('click', () => {
        setDrawerOpen(!drawerOpen);
      });
    }

    if (reloadBtn) {
      reloadBtn.addEventListener('click', () => {
        workspaceConnected = false;
        if (frameEl) {
          frameEl.removeAttribute('src');
        }
        void checkAndConnectWorkspace(true);
      });
    }

    if (openTabBtn) {
      openTabBtn.addEventListener('click', openFullWorkspaceTab);
    }

    if (offlineOpenTabBtn) {
      offlineOpenTabBtn.addEventListener('click', openFullWorkspaceTab);
    }

    if (retryBtn) {
      retryBtn.addEventListener('click', () => {
        void checkAndConnectWorkspace(true);
      });
    }

    if (copyCmdBtn && devCmdEl) {
      copyCmdBtn.addEventListener('click', () => {
        const text = (devCmdEl.textContent || '').trim();
        if (!text || !navigator.clipboard) return;
        navigator.clipboard.writeText(text).then(() => {
          copyCmdBtn.textContent = 'Copied';
          setTimeout(() => {
            copyCmdBtn.textContent = 'Copy';
          }, 1600);
        }).catch(() => {});
      });
    }

    if (copyCaptionsBtn) {
      copyCaptionsBtn.addEventListener('click', () => {
        const lines = Array.from(captionsById.values());
        if (lines.length === 0 || !navigator.clipboard) return;
        navigator.clipboard.writeText(formatCaptionsForCopy(lines)).then(() => {
          copyCaptionsBtn.textContent = 'Copied';
          setTimeout(() => {
            copyCaptionsBtn.textContent = 'Copy Captions';
          }, 1600);
        }).catch(() => {});
      });
    }

    if (clearCaptionsBtn) {
      clearCaptionsBtn.addEventListener('click', () => {
        clearRenderedCaptions();
        if (chromeApi && chromeApi.runtime && typeof chromeApi.runtime.sendMessage === 'function') {
          try {
            chromeApi.runtime.sendMessage({ type: 'CLEAR_MEET_CAPTIONS' }, () => {
              void chromeApi.runtime.lastError;
            });
          } catch {
            // Ignore send error.
          }
        }
      });
    }

    if (chromeApi && chromeApi.runtime) {
      if (typeof chromeApi.runtime.sendMessage === 'function') {
        try {
          chromeApi.runtime.sendMessage({ type: 'GET_MEET_STATE' }, (res) => {
            if (chromeApi.runtime.lastError || !res || !res.ok) return;
            if (res.callStatus) {
              updateCallBadge(res.callStatus);
            }
            if (Array.isArray(res.captions)) {
              for (const line of res.captions) {
                renderOrUpdateCaptionLine(line, false);
              }
              if (captionsListEl) {
                captionsListEl.scrollTop = captionsListEl.scrollHeight;
              }
            }
          });
        } catch {
          // Ignore startup state error.
        }
      }

      if (chromeApi.runtime.onMessage && typeof chromeApi.runtime.onMessage.addListener === 'function') {
        chromeApi.runtime.onMessage.addListener((message) => {
          if (!message || typeof message.type !== 'string') return;
          if (message.type === 'MEET_CAPTION_LINE' && message.line) {
            if (message.callStatus) updateCallBadge(message.callStatus);
            renderOrUpdateCaptionLine(message.line, true);
            forwardCaptionToWorkspaceFrame(message.line);
          } else if (message.type === 'MEET_STATUS_SYNC' && message.callStatus) {
            updateCallBadge(message.callStatus);
          } else if (message.type === 'MEET_CAPTIONS_CLEARED') {
            clearRenderedCaptions();
          }
        });
      }
    }

    void checkAndConnectWorkspace(false);
    setInterval(() => {
      if (!workspaceConnected) {
        void checkAndConnectWorkspace(false);
      }
    }, POLL_INTERVAL_MS);
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.__KeyleafSidePanelInternals = {
      WORKSPACE_URL,
      THEME_STORAGE_KEY,
      LEGACY_THEME_STORAGE_KEY,
      probeWorkspaceReachable,
      formatCaptionsForCopy,
      formatClockTime,
      readThemeWithLegacyFallback,
    };
    if (!globalThis.__KeyleafDisableAutoMount && typeof document !== 'undefined') {
      initSidePanel();
    }
  }
})();
