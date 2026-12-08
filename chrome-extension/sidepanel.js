(() => {
  'use strict';

  const WORKSPACE_PREFERENCES_KEY = 'keyleaf_meeting_workspace_v1';
  const DEFAULT_WORKSPACE_ADDRESS = 'http://127.0.0.1:5173';
  const WORKSPACE_TRUST_KEY = 'keyleaf_trusted_workspace_address_v2';
  const LEGACY_WORKSPACE_TRUST_KEY = 'keyleaf_trusted_workspace_origin_v1';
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

  function readWorkspaceTarget(input) {
    try {
      const url = new URL(input);
      const local = ['127.0.0.1', 'localhost'].includes(url.hostname);
      if (url.username || url.password || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.pathname.endsWith('.git')) return null;
      url.hash = '';
      const address = url.href;
      url.searchParams.set('live', '1');
      url.searchParams.set('meet', '1');
      const probeLocally = local && url.protocol === 'http:' && url.port === '5173';
      return { address, url: url.href, origin: url.origin, probeLocally };
    } catch {
      return null;
    }
  }

  function isTrustedWorkspace(target, approvedAddress) {
    return Boolean(target && (target.address === DEFAULT_WORKSPACE_ADDRESS + '/' || target.address === approvedAddress));
  }

  function workspaceCallStatus(status) {
    const { inCall, captionsEnabled, callCode, callTitle, provider } = status;
    return { inCall, captionsEnabled, callCode, callTitle, provider };
  }

  async function probeWorkspaceReachable(fetchImpl, workspaceUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2200);
    try {
      const response = await fetchImpl(workspaceUrl, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      });
      return Boolean(response?.ok);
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
    const workspaceStage = document.getElementById('vn-workspace-stage');
    const captionsDrawer = document.getElementById('vn-captions-drawer');
    const captionsCountEl = document.getElementById('vn-captions-count');
    const captionsListEl = document.getElementById('vn-captions-list');
    const captionsEmptyEl = document.getElementById('vn-captions-empty');
    const copyCaptionsBtn = document.getElementById('vn-copy-captions-btn');
    const clearCaptionsBtn = document.getElementById('vn-clear-captions-btn');
    const workspaceSettings = document.getElementById('vn-workspace-settings');
    const workspaceInput = document.getElementById('vn-workspace-url');
    const workspaceFeedback = document.getElementById('vn-workspace-feedback');
    const captionsOnlyBtn = document.getElementById('vn-captions-only-btn');
    const originNotice = document.getElementById('vn-workspace-origin');
    const approvalCard = document.getElementById('vn-workspace-approval');
    const approvalBtn = document.getElementById('vn-approve-workspace');
    const approvalAddress = document.getElementById('vn-approval-address');

    let currentTheme =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';
    let workspaceConnected = false;
    let frameReady = false;
    let approvedAddress = null;
    let approvingWorkspace = false;
    let approvalDelay;
    let checkingConnection = false;
    let connectionVersion = 0;
    let target = null;
    let captionsOnly = false;
    let workspaceAddress = null;
    let savingPreferences = false;
    let callStatus = null;
    const panelWindow = Promise.resolve(chromeApi?.windows?.getCurrent()).then((current) => current?.id ?? null).catch(() => null);
    let drawerOpen = false;
    let autoOpenedOnFirstCaption = false;
    const captionsById = new Map();
    const pendingWorkspaceCaptions = new Map();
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
      const provider = { meet: 'Google Meet', zoom: 'Zoom Web', teams: 'Microsoft Teams' }[callStatus.provider] ?? 'Google Meet';
      if (callStatus.inCall && callStatus.callCode) {
        callBadgeEl.textContent = `${provider} · ${callStatus.callCode}`;
      } else if (callStatus.inCall) {
        callBadgeEl.textContent = `${provider} call`;
      } else {
        callBadgeEl.textContent = 'Meeting companion';
      }
    }

    function postToWorkspace(type, payload) {
      if (captionsOnly || !isTrustedWorkspace(target, approvedAddress) || !frameReady || !workspaceConnected || !frameEl?.contentWindow) return;
      try {
        frameEl.contentWindow.postMessage(
          { source: 'keyleaf-meet-extension', type, ...payload },
          target.origin,
        );
      } catch {
        // Ignore cross-frame post error while frame navigates.
      }
    }

    function sendWorkspaceStatus() {
      if (callStatus) postToWorkspace('MEET_CALL_STATUS', { callStatus: workspaceCallStatus(callStatus) });
    }

    function sendWorkspaceCaption(line) {
      if (captionsOnly || !isTrustedWorkspace(target, approvedAddress)) return;
      if (frameReady) {
        postToWorkspace('MEET_CAPTION_LINE', { line });
        return;
      }
      pendingWorkspaceCaptions.set(line.lineId, line);
      if (pendingWorkspaceCaptions.size > 80) pendingWorkspaceCaptions.delete(pendingWorkspaceCaptions.keys().next().value);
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
      pendingWorkspaceCaptions.clear();
      for (const node of captionDomNodes.values()) {
        node.remove();
      }
      captionDomNodes.clear();
      updateCaptionsHeaderMeta();
    }

    async function checkAndConnectWorkspace(manualTrigger = false) {
      if (checkingConnection || captionsOnly || !isTrustedWorkspace(target, approvedAddress)) return;
      checkingConnection = true;
      const version = connectionVersion;
      if (manualTrigger && retryBtn) {
        retryBtn.textContent = 'Checking...';
      }

      // A hosted app may allow embedding without offering a cross-origin health endpoint.
      const reachable = !target.probeLocally || await probeWorkspaceReachable(globalThis.fetch.bind(globalThis), target.url);
      if (version !== connectionVersion) return;
      checkingConnection = false;

      if (retryBtn) {
        retryBtn.textContent = 'Retry Connection';
      }

      if (reachable) {
        if (!workspaceConnected) {
          workspaceConnected = true;
          if (frameEl && frameEl.getAttribute('src') !== target.url) {
            frameEl.setAttribute('src', target.url);
          }
        }
        if (frameEl) frameEl.hidden = false;
        if (offlineSection) offlineSection.hidden = true;
      } else {
        resetConnection();
        if (frameEl) frameEl.hidden = true;
        if (offlineSection) offlineSection.hidden = false;
        if (offlineDescEl) {
          offlineDescEl.textContent = 'Start your local Keyleaf workspace, then try again.';
        }
      }
    }

    function openFullWorkspaceTab() {
      if (!isTrustedWorkspace(target, approvedAddress) || captionsOnly) return;
      if (chromeApi && chromeApi.tabs && typeof chromeApi.tabs.create === 'function') {
        chromeApi.tabs.create({ url: target.url });
      } else {
        window.open(target.url, '_blank', 'noopener,noreferrer');
      }
    }

    function resetConnection() {
      connectionVersion += 1;
      checkingConnection = false;
      workspaceConnected = false;
      frameReady = false;
      pendingWorkspaceCaptions.clear();
      frameEl?.removeAttribute('src');
      if (frameEl) frameEl.hidden = true;
    }

    function refreshWorkspaceConnection() {
      resetConnection();
      const needsApproval = !captionsOnly && !isTrustedWorkspace(target, approvedAddress);
      if (workspaceStage) workspaceStage.hidden = captionsOnly;
      if (approvalCard) approvalCard.hidden = !needsApproval;
      if (originNotice) {
        originNotice.hidden = !target || target.address === DEFAULT_WORKSPACE_ADDRESS + '/';
        originNotice.textContent = target ? `Workspace: ${target.address}` : '';
      }
      const canConnect = !captionsOnly && !needsApproval && Boolean(target);
      if (canConnect) frameEl?.setAttribute('allow', 'microphone; display-capture; clipboard-write');
      else frameEl?.removeAttribute('allow');
      for (const button of [openTabBtn, offlineOpenTabBtn, reloadBtn, retryBtn]) if (button) button.disabled = !canConnect;
      if (offlineSection) offlineSection.hidden = !canConnect;
      if (offlineDescEl) offlineDescEl.textContent = 'Connecting to Keyleaf...';
      if (captionsOnly) setDrawerOpen(true);
      void checkAndConnectWorkspace();
    }

    function renderApprovalAddress(address) {
      if (approvalAddress) approvalAddress.textContent = address;
      if (!approvalBtn || approvalBtn.dataset.address === address) return;
      clearTimeout(approvalDelay);
      approvalBtn.dataset.address = address;
      approvalBtn.disabled = true;
      approvalDelay = setTimeout(() => {
        approvalDelay = undefined;
        approvalBtn.disabled = approvingWorkspace;
      }, 250);
    }

    function applyWorkspacePreferences(value) {
      const address = typeof value?.url === 'string' && readWorkspaceTarget(value.url) ? value.url : DEFAULT_WORKSPACE_ADDRESS;
      const nextCaptionsOnly = value?.captionsOnly === true;
      if (workspaceAddress === address && captionsOnly === nextCaptionsOnly) return;
      workspaceAddress = address;
      target = readWorkspaceTarget(address);
      if (approvedAddress && approvedAddress !== target.address) {
        approvedAddress = null;
        void chromeApi.storage.local.remove(WORKSPACE_TRUST_KEY).catch(() => {});
      }
      captionsOnly = nextCaptionsOnly;
      if (workspaceInput) workspaceInput.value = workspaceAddress;
      if (workspaceSettings) workspaceSettings.hidden = false;
      captionsOnlyBtn?.setAttribute('aria-pressed', String(captionsOnly));
      if (workspaceFeedback) workspaceFeedback.textContent = '';
      renderApprovalAddress(target.address);
      refreshWorkspaceConnection();
    }

    function applyApprovedAddress(address) {
      const nextAddress = typeof address === 'string' && (!target || target.address === address) ? address : null;
      if (nextAddress === approvedAddress) return;
      approvedAddress = nextAddress;
      if (target) refreshWorkspaceConnection();
    }

    async function approveWorkspace(event) {
      const address = approvalBtn.dataset.address;
      if (!event.isTrusted || address !== target?.address || captionsOnly || approvingWorkspace || savingPreferences) return;
      approvingWorkspace = true;
      approvalBtn.disabled = true;
      try {
        await chromeApi.storage.local.set({ [WORKSPACE_TRUST_KEY]: address });
        if (target.address === address) applyApprovedAddress(address);
        else await chromeApi.storage.local.remove(WORKSPACE_TRUST_KEY);
      } catch {
        if (workspaceFeedback) workspaceFeedback.textContent = 'Could not confirm this address. Try again.';
        workspaceSettings?.closest('details')?.setAttribute('open', '');
      } finally {
        approvingWorkspace = false;
        approvalBtn.disabled = Boolean(approvalDelay);
      }
    }
    approvalBtn?.addEventListener('click', (event) => void approveWorkspace(event));

    async function saveWorkspacePreferences(value) {
      if (savingPreferences || approvingWorkspace) return;
      savingPreferences = true;
      try {
        const next = readWorkspaceTarget(value.url);
        if (next.address !== target?.address && next.address !== approvedAddress) {
          applyApprovedAddress(null);
          await chromeApi.storage.local.remove([WORKSPACE_TRUST_KEY, LEGACY_WORKSPACE_TRUST_KEY]);
        }
        await chromeApi.storage.sync.set({ [WORKSPACE_PREFERENCES_KEY]: value });
        applyWorkspacePreferences(value);
        if (workspaceFeedback) workspaceFeedback.textContent = 'Settings saved.';
      } catch {
        if (workspaceFeedback) workspaceFeedback.textContent = 'Could not save settings. Try again.';
      } finally {
        savingPreferences = false;
      }
    }

    workspaceSettings?.addEventListener('submit', (event) => {
      event.preventDefault();
      const url = workspaceInput?.value.trim() || DEFAULT_WORKSPACE_ADDRESS;
      if (!readWorkspaceTarget(url)) {
        if (workspaceFeedback) workspaceFeedback.textContent = 'Enter an HTTPS address or a local HTTP address.';
        return;
      }
      void saveWorkspacePreferences({ url, captionsOnly });
    });
    captionsOnlyBtn?.addEventListener('click', () => void saveWorkspacePreferences({ url: workspaceAddress, captionsOnly: !captionsOnly }));

    let syncChanged = false;
    let trustChanged = false;
    chromeApi?.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'sync' && changes[WORKSPACE_PREFERENCES_KEY]) {
        syncChanged = true;
        applyWorkspacePreferences(changes[WORKSPACE_PREFERENCES_KEY].newValue);
      } else if (area === 'local' && changes[WORKSPACE_TRUST_KEY]) {
        trustChanged = true;
        applyApprovedAddress(changes[WORKSPACE_TRUST_KEY].newValue);
      }
    });
    frameEl?.addEventListener('load', () => {
      if (!workspaceConnected || !target || frameEl.getAttribute('src') !== target.url ||
          frameEl.contentDocument?.URL === 'about:blank') return;
      frameReady = true;
      sendWorkspaceStatus();
      for (const line of pendingWorkspaceCaptions.values()) sendWorkspaceCaption(line);
      pendingWorkspaceCaptions.clear();
    });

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
        resetConnection();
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
          void panelWindow.then((windowId) => chromeApi.runtime.sendMessage({ type: 'CLEAR_MEET_CAPTIONS', windowId })).catch(() => {});
        }
      });
    }

    function updateStatus(status) {
      callStatus = status;
      updateCallBadge(status);
      sendWorkspaceStatus();
    }

    function applyLiveMessage(message) {
      switch (message.type) {
        case 'MEET_CAPTION_LINE':
          if (!message.line) return;
          if (message.callStatus.inCall && !callStatus?.inCall) updateStatus(message.callStatus);
          callStatus = message.callStatus;
          updateCallBadge(callStatus);
          renderOrUpdateCaptionLine(message.line, true);
          sendWorkspaceCaption(message.line);
          break;
        case 'MEET_STATUS_SYNC':
          updateStatus(message.callStatus);
          break;
        case 'MEET_CAPTIONS_CLEARED':
          clearRenderedCaptions();
          break;
      }
    }

    void panelWindow.then((windowId) => {
      if (!chromeApi?.runtime || !Number.isInteger(windowId) || windowId < 0) return;
      const backgroundUrl = chromeApi.runtime.getURL('background.js');
      const waiting = [];
      let loadingSnapshot = true;
      chromeApi.runtime.onMessage.addListener((message, sender) => {
        if (sender?.tab || sender?.url !== backgroundUrl || message?.callStatus?.windowId !== windowId) return;
        if (loadingSnapshot) {
          waiting.push(message);
          if (waiting.length > 160) waiting.shift();
        } else {
          applyLiveMessage(message);
        }
      });
      chromeApi.runtime.sendMessage({ type: 'GET_MEET_STATE', windowId }, (res) => {
        loadingSnapshot = false;
        if (!chromeApi.runtime.lastError && res?.ok && res.callStatus?.windowId === windowId) {
          const cleared = waiting.some((message) => message.type === 'MEET_CAPTIONS_CLEARED');
          if (!cleared && Array.isArray(res.captions)) {
            for (const line of res.captions) renderOrUpdateCaptionLine(line, false);
            if (captionsListEl) captionsListEl.scrollTop = captionsListEl.scrollHeight;
          }
          if (!waiting.some((message) => message.type === 'MEET_STATUS_SYNC')) updateStatus(res.callStatus);
        }
        for (const message of waiting) applyLiveMessage(message);
      });
    });

    void Promise.allSettled([
      chromeApi?.storage?.local?.get(WORKSPACE_TRUST_KEY),
      chromeApi?.storage?.sync?.get(WORKSPACE_PREFERENCES_KEY),
    ]).then(([local, sync]) => {
      if (!trustChanged && local.status === 'fulfilled') applyApprovedAddress(local.value?.[WORKSPACE_TRUST_KEY]);
      if (!syncChanged) applyWorkspacePreferences(sync.status === 'fulfilled' ? sync.value?.[WORKSPACE_PREFERENCES_KEY] : null);
    });
    setInterval(() => {
      if (!workspaceConnected) {
        void checkAndConnectWorkspace(false);
      }
    }, POLL_INTERVAL_MS);
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.__KeyleafSidePanelInternals = {
      DEFAULT_WORKSPACE_ADDRESS,
      readWorkspaceTarget,
      isTrustedWorkspace,
      workspaceCallStatus,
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
