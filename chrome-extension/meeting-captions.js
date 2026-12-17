(() => {
  'use strict';

  const platforms = {
    teams: {
      regions: '[data-tid="closed-caption-v2-window-wrapper"], [data-tid="closed-captions-renderer"], [data-tid="closed-caption-renderer-wrapper"], [data-tid*="closed-caption"][role="log"]',
      text: '[data-tid="closed-caption-text"], [data-tid="closed-caption-message"]',
      name: '[data-tid="author"], [data-tid="closed-caption-author"]',
      leave: '#hangup-button, [data-tid="hangup-main-btn"], [data-tid="call-hangup"], [data-tid="hangup-button"]',
      title: '[data-tid="call-title"], [data-tid="meeting-title"]',
    },
    zoom: {
      regions: '.lt-full-transcript__list, [role="list"][aria-label*="transcript" i]',
      overlay: '#live-transcription-subtitle, .live-transcription-subtitle__box',
      activeSpeaker: '.speaker-active-container__video-frame .video-avatar__avatar-name, .speaker-bar-container__video-frame--active .video-avatar__avatar-name',
      text: '[class*="__message"], [class*="__text"], [class*="caption-text"], [class*="subtitle-text"]',
      name: '[class*="speaker-name"], [class*="display-name"], [class$="__name"]',
      leave: '.footer__leave-btn, .footer-button__leave-btn, [class*="leave-meeting"] button',
      title: '.meeting-info-container__topic, [class*="meeting-topic"]',
    },
  };

  function isZoomHost(hostname) {
    return hostname === 'zoom.us' || hostname.endsWith('.zoom.us');
  }

  function identifyPlatform(location) {
    const { hostname, pathname } = location;
    if (isZoomHost(hostname) && /^\/wc\/(?:join\/)?\d+(?:\/|$)/.test(pathname)) return 'zoom';
    if (['teams.microsoft.com', 'teams.live.com', 'teams.cloud.microsoft'].includes(hostname)) return 'teams';
    return null;
  }

  function readText(element) {
    return element?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  }

  function isVisible(element) {
    return Boolean(element && !element.closest('[hidden], [aria-hidden="true"]') && element.getClientRects().length);
  }

  function readMeeting(doc, location, kind) {
    const platform = platforms[kind];
    if (!platform) return { inCall: false, callCode: '', callTitle: '', captionsEnabled: false, lines: [] };
    const firstVisible = (selector) => selector && [...doc.querySelectorAll(selector)].find(isVisible);
    const inCall = Boolean(firstVisible(platform.leave + ', button[aria-label="Leave meeting" i], button[aria-label="Leave call" i], button[aria-label="Rời khỏi cuộc gọi" i]'));
    const captionNodes = (region) => [...region.querySelectorAll(platform.text)].filter((element) =>
      isVisible(element) && !element.querySelector(platform.text) && readText(element));
    const transcripts = inCall ? [...doc.querySelectorAll(platform.regions)].filter(isVisible) : [];
    let region;
    let candidates = [];
    for (const transcript of transcripts) {
      const nodes = captionNodes(transcript);
      if (nodes.length === 0) continue;
      region = transcript;
      candidates = nodes;
      break;
    }
    const overlay = inCall && !region && firstVisible(platform.overlay);
    if (overlay) {
      region = overlay;
      candidates = captionNodes(overlay);
      if (candidates.length === 0) {
        const items = [...overlay.querySelectorAll('.live-transcription-subtitle__item')].filter(isVisible);
        candidates = items.length ? items : [overlay];
      }
    }

    const lastCaption = candidates.at(-1);
    const lines = candidates.slice(-30).map((element) => {
      let row = element;
      let author = null;
      while (row && (row !== region || candidates.length === 1)) {
        const names = [...row.querySelectorAll(platform.name)].filter(isVisible);
        if (names.length > 1) break;
        if (names.length === 1) {
          [author] = names;
          break;
        }
        if (row === region) break;
        row = row.parentElement;
      }
      const namedSpeaker = readText(author);
      const inferred = overlay && element === lastCaption && platform.activeSpeaker && readText(firstVisible(platform.activeSpeaker));
      let spoken = readText(element);
      if (author && element.contains(author)) {
        const caption = element.cloneNode(true);
        const names = [...element.querySelectorAll(platform.name)];
        caption.querySelectorAll(platform.name)[names.indexOf(author)]?.remove();
        spoken = readText(caption).replace(/^[:\s]+/, '');
      }
      return { element, speaker: namedSpeaker || inferred || 'Speaker', inferred: !namedSpeaker, overlay: Boolean(overlay), text: spoken };
    }).filter(({ text }) => text);

    return {
      inCall,
      callCode: kind === 'zoom' ? location.pathname.match(/\d{6,}/)?.[0] ?? '' : '',
      callTitle: inCall ? readText(doc.querySelector(platform.title)) : '',
      captionsEnabled: Boolean(region || transcripts.length),
      lines,
    };
  }

  function observeMeeting(doc, location, send, Observer, options = {}) {
    const stageController = options.stageController ?? null;
    const prefix = Math.random().toString(36).slice(2, 9);
    let previousStatus = '';
    let previousInCall = false;
    let lastStageSig = '';
    let counter = 0;
    let activeLines = new WeakMap();
    let timer;
    let lastHref = location.href;

    function continuesCaption(previous, text) {
      if (previous.startsWith(text) || text.startsWith(previous)) return true;
      const left = previous.split(' ');
      const right = text.split(' ');
      if (left.length !== right.length || left.length < 3) return false;
      const last = left.length - 1;
      return left.slice(0, last).every((word, index) => word === right[index]) &&
        left[last].length >= 4 && left[last].slice(0, 3) === right[last].slice(0, 3);
    }

    function scan() {
      const provider = identifyPlatform(location);
      const { lines, ...status } = readMeeting(doc, location, provider);
      const wasInCall = previousInCall;
      previousInCall = status.inCall;
      if (stageController) {
        if (wasInCall && !status.inCall) {
          stageController.bumpEpochAndPurge('session_ended', 90_000, { includeProbe: false });
        }
        stageController.setInCall(status.inCall, { videoId: status.callCode });
      }
      const stageState = status.inCall && stageController
        ? stageController.pollStatusNow()
        : { presenting: false, adPlaying: false, stageSource: 'none', stageDimensions: null };
      lastStageSig = JSON.stringify(stageState);
      const fullStatus = {
        ...status,
        presenting: stageState.presenting,
        adPlaying: false,
        stageSource: stageState.stageSource,
        stageDimensions: stageState.stageDimensions,
      };
      const nextStatus = JSON.stringify([provider, fullStatus]);
      if (previousStatus !== nextStatus) {
        previousStatus = nextStatus;
        send({ type: 'MEET_CALL_STATUS', provider, ...fullStatus });
      }
      const nextLines = new WeakMap();
      for (const { element, speaker: currentSpeaker, text, inferred, overlay } of lines) {
        const previous = activeLines.get(element);
        const continuing = previous && (!overlay || continuesCaption(previous.text, text));
        const speaker = inferred && continuing ? previous.speaker : currentSpeaker;
        const lineId = continuing && previous.speaker === speaker ? previous.lineId : `${provider}-${prefix}-${++counter}`;
        nextLines.set(element, { lineId, speaker, text });
        if (previous?.text === text && previous.lineId === lineId) continue;
        send({ type: 'MEET_CAPTION_LINE', provider, line: { lineId, speaker, text, timestampMs: Date.now(), callCode: status.callCode } });
      }
      activeLines = nextLines;
    }

    const observer = new Observer(() => {
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; scan(); }, 150);
    });
    observer.observe(doc.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden', 'aria-hidden'] });
    const routeTimer = setInterval(() => {
      if (lastHref !== location.href) {
        lastHref = location.href;
        scan();
        return;
      }
      if (previousInCall && stageController) {
        const nextStageSig = JSON.stringify(stageController.pollStatusNow());
        if (nextStageSig !== lastStageSig) {
          scan();
        }
      }
    }, 1000);
    const refresh = () => {
      previousStatus = '';
      scan();
    };
    const onVisibility = () => { if (!doc.hidden) refresh(); };
    doc.addEventListener?.('visibilitychange', onVisibility);
    scan();
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      clearInterval(routeTimer);
      doc.removeEventListener?.('visibilitychange', onVisibility);
      stageController?.destroy();
    };
    return { stop, refresh };
  }

  globalThis.__KeyleafMeetingReaders = { identifyPlatform, readMeeting, observeMeeting };
  if (typeof document !== 'undefined' && globalThis.chrome?.runtime?.sendMessage &&
      !globalThis.__KeyleafMeetingMounted && (identifyPlatform(location) ||
        (isZoomHost(location.hostname) && location.pathname.startsWith('/wc/')))) {
    globalThis.__KeyleafMeetingMounted = true;
    const provider = identifyPlatform(location) || (isZoomHost(location.hostname) ? 'zoom' : 'teams');
    let refreshRef = null;
    const stageController = globalThis.__KeyleafStageCapture?.createStageCaptureController({
      provider,
      chromeApi: chrome,
      doc: document,
      win: window,
      getCallCode: () => (provider === 'zoom' ? location.pathname.match(/\d{6,}/)?.[0] ?? '' : ''),
      onStageStatusChange: () => refreshRef?.(),
    }) ?? null;
    const { stop, refresh } = observeMeeting(document, location, (data) => {
      try {
        const pending = chrome.runtime.sendMessage(data);
        if (pending && typeof pending.then === 'function') {
          pending.then((res) => {
            if (data?.type === 'MEET_CALL_STATUS' && typeof res?.stageCaptureEnabled === 'boolean') {
              stageController?.setEnabled(res.stageCaptureEnabled);
            }
          }).catch(() => {});
        }
      } catch { /* Extension reloaded. */ }
    }, MutationObserver, { stageController });
    refreshRef = refresh;
    const onMeetingRefresh = (message, sender) => {
      if (sender.id !== chrome.runtime.id || sender.tab) return;
      if (message?.type === 'REFRESH_MEET_CALL_STATUS') {
        refresh();
      } else if (message?.type === 'STAGE_CAPTURE_CONTROL') {
        stageController?.setEnabled(message.enabled === true);
      }
    };
    chrome.runtime.onMessage.addListener(onMeetingRefresh);
    window.addEventListener('pagehide', (event) => {
      if (event.persisted) return;
      chrome.runtime.onMessage.removeListener(onMeetingRefresh);
      stop();
    });
  }
})();
