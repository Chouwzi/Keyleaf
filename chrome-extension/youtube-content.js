(() => {
  'use strict';

  const YOUTUBE_HOSTS = new Set(['www.youtube.com', 'm.youtube.com']);
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
  const LIVE_PATH_RE = /^\/live\/([A-Za-z0-9_-]{6,20})(?:[/?#]|$)/;

  const POST_AD_SETTLE_MS = 600;
  const NAV_SUPPRESSION_TIMEOUT_MS = 5000;
  const AD_PURGE_WINDOW_MS = 4000;
  const NAV_PURGE_WINDOW_MS = 90_000;
  const CAPTION_DEBOUNCE_MS = 250;
  const CAPTION_THROTTLE_MS = 650;
  const CAPTION_LINE_MAX_AGE_MS = 6000;
  const CAPTION_LINE_MAX_CHARS = 160;
  const CAPTION_TAIL_MAX_WORDS = 48;

  const AD_OVERLAY_SELECTORS = [
    '.ytp-ad-player-overlay',
    '.ytp-ad-player-overlay-layout',
    '.ytp-ad-skip-button',
    '.ytp-skip-ad-button',
    '.ytp-ad-skip-button-modern',
    '.ytp-ad-preview-container',
    '.ytp-ad-badge',
    '.ytp-ad-simple-ad-badge',
  ].join(', ');

  const CHANNEL_NAME_SELECTORS = [
    '.slim-owner-channel-name',
    '#owner #channel-name a',
    'ytd-channel-name a',
    '#upload-info #channel-name a',
  ];

  const TITLE_SELECTORS = [
    'h1.ytd-watch-metadata yt-formatted-string',
    'h1.ytd-watch-metadata',
    'h1.title',
    '.slim-video-information-title',
  ];

  function normalizeWhitespace(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim();
  }

  const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

  function normalizeWord(word) {
    const chars = Array.from(String(word || '').toLowerCase());
    let start = 0;
    let end = chars.length;
    while (start < end && !WORD_CHAR_RE.test(chars[start])) start += 1;
    while (end > start && !WORD_CHAR_RE.test(chars[end - 1])) end -= 1;
    return chars.slice(start, end).join('');
  }

  function stripYouTubeTitleSuffix(title) {
    if (!title.toLowerCase().endsWith('youtube')) return title;
    const before = title.slice(0, title.length - 'youtube'.length).trimEnd();
    if (!before.endsWith('-')) return title;
    return before.slice(0, -1).trimEnd();
  }

  function parseYouTubeRoute(locationObj) {
    if (!locationObj) return { active: false, videoId: '', isLive: false };
    const protocol = locationObj.protocol || 'https:';
    if (protocol !== 'https:') return { active: false, videoId: '', isLive: false };
    const hostname = String(locationObj.hostname || '').toLowerCase();
    if (!YOUTUBE_HOSTS.has(hostname)) return { active: false, videoId: '', isLive: false };

    const pathname = String(locationObj.pathname || '');
    if (pathname === '/watch') {
      let videoId = '';
      try {
        const search = String(locationObj.search || '');
        const params = new URLSearchParams(search);
        videoId = params.get('v') || '';
      } catch {
        videoId = '';
      }
      if (VIDEO_ID_RE.test(videoId)) {
        return { active: true, videoId, isLive: false };
      }
      return { active: false, videoId: '', isLive: false };
    }

    const liveMatch = pathname.match(LIVE_PATH_RE);
    if (liveMatch && VIDEO_ID_RE.test(liveMatch[1])) {
      return { active: true, videoId: liveMatch[1], isLive: true };
    }

    return { active: false, videoId: '', isLive: false };
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (el.hidden) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"]')) return false;
    if (typeof el.getClientRects === 'function') {
      const rects = el.getClientRects();
      if (rects && rects.length > 0) return true;
      if (el.offsetWidth > 0 || el.offsetHeight > 0) return true;
      return false;
    }
    return true;
  }

  function hasClass(el, className) {
    if (!el) return false;
    if (el.classList && typeof el.classList.contains === 'function') {
      return el.classList.contains(className);
    }
    const raw = (typeof el.getAttribute === 'function' ? el.getAttribute('class') : el.className) || '';
    return String(raw).split(/\s+/).includes(className);
  }

  function findYouTubePlayer(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    return doc.querySelector('#movie_player');
  }

  function findYouTubeMainVideo(doc) {
    const player = findYouTubePlayer(doc);
    if (!player || typeof player.querySelector !== 'function') return null;
    return player.querySelector('video.html5-main-video') || player.querySelector('video');
  }

  function isYouTubeAdPlaying(doc, playerEl) {
    const player = playerEl || findYouTubePlayer(doc);
    if (!player) return false;
    if (hasClass(player, 'ad-showing') || hasClass(player, 'ad-interrupting')) {
      return true;
    }
    if (typeof player.querySelectorAll === 'function') {
      const signals = player.querySelectorAll(AD_OVERLAY_SELECTORS);
      for (const el of signals) {
        if (isElementVisible(el)) return true;
      }
    }
    return false;
  }

  function readYouTubeTitle(doc) {
    if (!doc) return '';
    if (typeof doc.querySelector === 'function') {
      for (const selector of TITLE_SELECTORS) {
        const node = doc.querySelector(selector);
        const text = normalizeWhitespace(node?.textContent || '');
        if (text) return text.slice(0, 120);
      }
    }
    const rawTitle = normalizeWhitespace(doc.title || '');
    if (!rawTitle) return '';
    return stripYouTubeTitleSuffix(rawTitle.replace(/^\(\d+\)\s*/, ''))
      .trim()
      .slice(0, 120);
  }

  function readYouTubeSpeaker(doc) {
    if (doc && typeof doc.querySelector === 'function') {
      for (const selector of CHANNEL_NAME_SELECTORS) {
        const node = doc.querySelector(selector);
        if (node && isElementVisible(node)) {
          const text = normalizeWhitespace(node.textContent || '');
          if (text) return text.slice(0, 80);
        }
      }
    }
    const title = readYouTubeTitle(doc);
    if (title) return title.slice(0, 80);
    return 'YouTube';
  }

  function readYouTubeCaptionText(playerEl) {
    if (!playerEl || typeof playerEl.querySelectorAll !== 'function') {
      return { hasContainer: false, text: '' };
    }
    const container = typeof playerEl.querySelector === 'function'
      ? playerEl.querySelector('.ytp-caption-window-container')
      : null;

    const visualLines = Array.from(playerEl.querySelectorAll('.caption-visual-line'))
      .filter((el) => isElementVisible(el));
    let parts = visualLines.map((el) => normalizeWhitespace(el.textContent || '')).filter(Boolean);

    if (parts.length === 0) {
      const segments = Array.from(playerEl.querySelectorAll('.ytp-caption-segment'))
        .filter((el) => isElementVisible(el));
      parts = segments.map((el) => normalizeWhitespace(el.textContent || '')).filter(Boolean);
    }

    const text = normalizeWhitespace(parts.join(' '));
    const hasContainer = Boolean(container && isElementVisible(container)) || parts.length > 0;
    return { hasContainer, text };
  }

  function findSuffixPrefixOverlap(tailNorm, visibleNorm, minOverlap) {
    const maxLen = Math.min(tailNorm.length, visibleNorm.length);
    for (let k = maxLen; k >= minOverlap; k -= 1) {
      let matched = true;
      const tailStart = tailNorm.length - k;
      for (let i = 0; i < k; i += 1) {
        if (!tailNorm[tailStart + i] || tailNorm[tailStart + i] !== visibleNorm[i]) {
          matched = false;
          break;
        }
      }
      if (matched) return k;
    }
    return 0;
  }

  function containsContiguousSubsequence(haystack, needle) {
    if (needle.length === 0 || needle.length > haystack.length) return false;
    const startSearch = Math.max(0, haystack.length - 28);
    const limit = haystack.length - needle.length;
    for (let i = startSearch; i <= limit; i += 1) {
      let ok = true;
      for (let j = 0; j < needle.length; j += 1) {
        if (haystack[i + j] !== needle[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  function createYouTubeCaptionTracker(options = {}) {
    const nowFn = options.now ?? (() => Date.now());
    const setTimeoutFn = options.setTimeout ?? globalThis.setTimeout;
    const clearTimeoutFn = options.clearTimeout ?? globalThis.clearTimeout;
    const onEmit = options.onEmit ?? (() => {});

    let seq = 0;
    let emittedTailWords = [];
    let activeLine = null;
    let pendingNewWords = 0;
    let dirtyPending = false;
    let flushTimer = null;
    let lastRawVisible = '';

    function clearFlushTimer() {
      if (flushTimer) {
        clearTimeoutFn(flushTimer);
        flushTimer = null;
      }
    }

    function pushTailWords(words) {
      for (const w of words) emittedTailWords.push(w);
      if (emittedTailWords.length > CAPTION_TAIL_MAX_WORDS) {
        emittedTailWords.splice(0, emittedTailWords.length - CAPTION_TAIL_MAX_WORDS);
      }
    }

    function buildPayload(line) {
      return {
        lineId: line.lineId,
        speaker: line.speaker,
        text: line.text,
        timestampMs: line.startedAtMs,
        callCode: line.videoId,
        provider: 'youtube',
      };
    }

    function flush(forceNow) {
      clearFlushTimer();
      if (!activeLine || !dirtyPending) return null;
      const now = forceNow ?? nowFn();
      activeLine.lastEmittedAtMs = now;
      pendingNewWords = 0;
      dirtyPending = false;
      const payload = buildPayload(activeLine);
      onEmit(payload);
      return payload;
    }

    function scheduleFlush(delayMs) {
      if (flushTimer) return;
      flushTimer = setTimeoutFn(() => {
        flushTimer = null;
        flush();
      }, Math.max(20, delayMs));
    }

    function computeCaptionOverlap(tailNorm, visibleNorm) {
      const minOverlap = tailNorm.length >= 2 && visibleNorm.length >= 2 ? 2 : 1;
      const directOverlap = findSuffixPrefixOverlap(tailNorm, visibleNorm, minOverlap);
      if (directOverlap > 0 || tailNorm.length < 3 || visibleNorm.length < 2) {
        return { overlap: directOverlap, revisedTrailingWord: false };
      }
      const revOverlap = findSuffixPrefixOverlap(tailNorm.slice(0, -1), visibleNorm, 2);
      if (revOverlap >= 2) {
        return { overlap: revOverlap, revisedTrailingWord: true };
      }
      return { overlap: 0, revisedTrailingWord: false };
    }

    function applyTrailingWordRevision(deltaWords, speaker, now) {
      activeLine.words.pop();
      activeLine.words.push(...deltaWords);
      activeLine.speaker = speaker;
      activeLine.text = activeLine.words.join(' ');
      activeLine.endedWithPunctuation = /[.?!]["')\]]?$/.test(activeLine.text);
      dirtyPending = true;
      pendingNewWords += Math.max(0, deltaWords.length - 1);
      return flush(now);
    }

    function canAppendToActiveLine(deltaText, videoId, speaker, now) {
      return Boolean(
        activeLine &&
        activeLine.videoId === videoId &&
        activeLine.speaker === speaker &&
        !activeLine.endedWithPunctuation &&
        now - activeLine.startedAtMs <= CAPTION_LINE_MAX_AGE_MS &&
        (activeLine.text.length + 1 + deltaText.length) <= CAPTION_LINE_MAX_CHARS,
      );
    }

    function startNewActiveLine(deltaWords, deltaText, videoId, speaker, now) {
      if (dirtyPending) flush(now);
      seq += 1;
      activeLine = {
        lineId: `yt-${videoId || 'video'}-${seq}`,
        videoId,
        speaker,
        words: deltaWords.slice(),
        text: deltaText,
        startedAtMs: now,
        lastEmittedAtMs: 0,
        endedWithPunctuation: /[.?!]["')\]]?$/.test(deltaText),
      };
      dirtyPending = true;
      pendingNewWords = deltaWords.length;
      return flush(now);
    }

    function appendToActiveLine(deltaWords, now) {
      activeLine.words.push(...deltaWords);
      activeLine.text = activeLine.words.join(' ');
      activeLine.endedWithPunctuation = /[.?!]["')\]]?$/.test(activeLine.text);
      dirtyPending = true;
      pendingNewWords += deltaWords.length;

      const elapsedSinceEmit = now - activeLine.lastEmittedAtMs;
      if (
        activeLine.endedWithPunctuation ||
        pendingNewWords >= 4 ||
        elapsedSinceEmit >= CAPTION_THROTTLE_MS
      ) {
        return flush(now);
      }
      scheduleFlush(CAPTION_THROTTLE_MS - elapsedSinceEmit);
      return null;
    }

    function processVisibleText(rawText, meta = {}) {
      const cleaned = normalizeWhitespace(rawText);
      if (!cleaned || cleaned === lastRawVisible) return null;
      lastRawVisible = cleaned;

      const visibleWords = cleaned.split(' ').filter(Boolean);
      if (visibleWords.length === 0) return null;

      const visibleNorm = visibleWords.map(normalizeWord);
      const tailNorm = emittedTailWords.map(normalizeWord);
      if (tailNorm.length > 0 && containsContiguousSubsequence(tailNorm, visibleNorm)) {
        return null;
      }

      const { overlap, revisedTrailingWord } = computeCaptionOverlap(tailNorm, visibleNorm);
      const deltaWords = visibleWords.slice(overlap);
      if (deltaWords.length === 0) return null;

      if (revisedTrailingWord && emittedTailWords.length > 0) {
        emittedTailWords.pop();
      }
      pushTailWords(deltaWords);

      const now = typeof meta.now === 'number' ? meta.now : nowFn();
      const videoId = String(meta.videoId || '');
      const speaker = normalizeWhitespace(meta.speaker || '') || 'YouTube';
      const deltaText = deltaWords.join(' ');

      if (revisedTrailingWord && activeLine && activeLine.words.length > 0 && activeLine.videoId === videoId) {
        return applyTrailingWordRevision(deltaWords, speaker, now);
      }
      if (!canAppendToActiveLine(deltaText, videoId, speaker, now)) {
        return startNewActiveLine(deltaWords, deltaText, videoId, speaker, now);
      }
      return appendToActiveLine(deltaWords, now);
    }

    function handleSeek() {
      clearFlushTimer();
      emittedTailWords = [];
      activeLine = null;
      pendingNewWords = 0;
      dirtyPending = false;
      lastRawVisible = '';
    }

    function reset() {
      handleSeek();
    }

    function getState() {
      return {
        activeLine: activeLine ? { ...activeLine } : null,
        tailLength: emittedTailWords.length,
        pendingNewWords,
      };
    }

    return {
      processVisibleText,
      flush,
      handleSeek,
      reset,
      getState,
    };
  }

  function startYouTubeCompanion(options = {}) {
    const doc = options.doc ?? (typeof document !== 'undefined' ? document : null);
    const win = options.win ?? (typeof window !== 'undefined' ? window : null);
    const chromeApi = options.chromeApi ?? globalThis.chrome;
    const stageCaptureApi = options.stageCaptureApi ?? globalThis.__KeyleafStageCapture;
    const MutationObserverCtor = options.MutationObserver ?? globalThis.MutationObserver;
    const nowFn = options.now ?? (() => Date.now());
    const setTimeoutFn = options.setTimeout ?? globalThis.setTimeout;
    const clearTimeoutFn = options.clearTimeout ?? globalThis.clearTimeout;
    const setIntervalFn = options.setInterval ?? globalThis.setInterval;
    const clearIntervalFn = options.clearInterval ?? globalThis.clearInterval;

    if (!doc || !win) return null;

    let destroyed = false;
    let currentRoute = { active: false, videoId: '', isLive: false };
    let adPlaying = false;
    let captionsEnabled = false;
    let postAdSettleTimer = null;
    let navSuppressionTimer = null;
    let captionDebounceTimer = null;
    let observedPlayer = null;
    let playerObserver = null;
    let boundVideo = null;
    let lastStatusSignature = '';

    function sendRuntimeMessage(payload, callback) {
      if (!chromeApi?.runtime || typeof chromeApi.runtime.sendMessage !== 'function') {
        if (callback) callback(null);
        return;
      }
      let settled = false;
      const done = (response) => {
        if (settled) return;
        settled = true;
        if (callback) callback(response);
      };
      try {
        const result = chromeApi.runtime.sendMessage(payload, (response) => {
          if (chromeApi.runtime.lastError) {
            done(null);
            return;
          }
          done(response);
        });
        if (result && typeof result.then === 'function') {
          result.then((response) => done(response), () => done(null));
        }
      } catch {
        done(null);
      }
    }

    const stageController = stageCaptureApi
      ? stageCaptureApi.createStageCaptureController({
          provider: 'youtube',
          chromeApi,
          doc,
          win,
          now: nowFn,
          setInterval: setIntervalFn,
          clearInterval: clearIntervalFn,
          setTimeout: setTimeoutFn,
          clearTimeout: clearTimeoutFn,
          selectPinnedElement: findYouTubeMainVideo,
          getCallCode: () => currentRoute.videoId,
          createCanvas: options.createCanvas,
          encodeStageElement: options.encodeStageElement,
          onStageStatusChange: () => {
            emitCallStatus(false);
          },
        })
      : null;

    const captionTracker = createYouTubeCaptionTracker({
      now: nowFn,
      setTimeout: setTimeoutFn,
      clearTimeout: clearTimeoutFn,
      onEmit: (line) => {
        if (destroyed || !currentRoute.active || adPlaying) return;
        sendRuntimeMessage({
          type: 'MEET_CAPTION_LINE',
          provider: 'youtube',
          line,
        });
      },
    });

    function clearPostAdTimer() {
      if (postAdSettleTimer) {
        clearTimeoutFn(postAdSettleTimer);
        postAdSettleTimer = null;
      }
    }

    function clearNavSuppressionTimer() {
      if (navSuppressionTimer) {
        clearTimeoutFn(navSuppressionTimer);
        navSuppressionTimer = null;
      }
    }

    function buildYouTubeStatusPayload() {
      const canPresent = currentRoute.active && !adPlaying;
      const stageState = canPresent && stageController
        ? stageController.pollStatusNow()
        : { presenting: false, adPlaying, stageSource: 'none', stageDimensions: null };

      return {
        type: 'MEET_CALL_STATUS',
        provider: 'youtube',
        inCall: currentRoute.active,
        captionsEnabled: currentRoute.active && captionsEnabled,
        callCode: currentRoute.active ? currentRoute.videoId : '',
        callTitle: currentRoute.active ? readYouTubeTitle(doc) : '',
        presenting: canPresent && Boolean(stageState.presenting || findYouTubeMainVideo(doc)),
        adPlaying: currentRoute.active && adPlaying,
        stageSource: canPresent ? stageState.stageSource : 'none',
        stageDimensions: canPresent ? stageState.stageDimensions : null,
      };
    }

    function emitCallStatus(force = false) {
      if (destroyed) return;
      const payload = buildYouTubeStatusPayload();
      const sig = JSON.stringify(payload);
      if (!force && sig === lastStatusSignature) return;
      lastStatusSignature = sig;

      sendRuntimeMessage(payload, (res) => {
        if (destroyed) return;
        if (typeof res?.stageCaptureEnabled === 'boolean' && stageController) {
          stageController.setEnabled(res.stageCaptureEnabled);
        }
      });
    }

    function schedulePostAdRecovery() {
      if (postAdSettleTimer) return;
      postAdSettleTimer = setTimeoutFn(() => {
        postAdSettleTimer = null;
        if (destroyed || !currentRoute.active) return;
        if (isYouTubeAdPlaying(doc, findYouTubePlayer(doc))) return;
        adPlaying = false;
        stageController?.setSuppressed(false, { adPlaying: false });
        emitCallStatus(true);
        scanCaptionsNow();
      }, POST_AD_SETTLE_MS);
    }

    function handleAdStateCheck() {
      if (destroyed || !currentRoute.active) return;
      const nextAd = isYouTubeAdPlaying(doc, findYouTubePlayer(doc));
      if (nextAd) {
        clearPostAdTimer();
        if (!adPlaying) {
          adPlaying = true;
          stageController?.setSuppressed(true, { adPlaying: true });
          stageController?.bumpEpochAndPurge('ad_started', AD_PURGE_WINDOW_MS, { includeProbe: true });
          emitCallStatus(true);
        }
        return;
      }
      if (adPlaying) {
        schedulePostAdRecovery();
      }
    }

    function scanCaptionsNow() {
      if (destroyed || !currentRoute.active) return;
      if (adPlaying) return;
      const player = findYouTubePlayer(doc);
      if (!player) return;
      const { hasContainer, text } = readYouTubeCaptionText(player);
      if (hasContainer !== captionsEnabled) {
        captionsEnabled = hasContainer;
        emitCallStatus(false);
      }
      if (!text) return;
      captionTracker.processVisibleText(text, {
        videoId: currentRoute.videoId,
        speaker: readYouTubeSpeaker(doc),
        now: nowFn(),
      });
    }

    function scheduleCaptionScan() {
      if (captionDebounceTimer) return;
      captionDebounceTimer = setTimeoutFn(() => {
        captionDebounceTimer = null;
        scanCaptionsNow();
      }, CAPTION_DEBOUNCE_MS);
    }

    function onVideoPause() {
      if (destroyed || !currentRoute.active || adPlaying) return;
      // Pausing on YouTube keeps presenting: true and performs one immediate settle snap.
      emitCallStatus(false);
      stageController?.triggerPauseSettle();
    }

    function onVideoSeeked() {
      if (destroyed || !currentRoute.active) return;
      captionTracker.handleSeek();
      stageController?.resetSettleTimer();
    }

    function onVideoReady() {
      if (destroyed || !currentRoute.active || adPlaying) return;
      emitCallStatus(false);
    }

    function detachVideoListeners() {
      if (!boundVideo) return;
      boundVideo.removeEventListener?.('pause', onVideoPause);
      boundVideo.removeEventListener?.('seeked', onVideoSeeked);
      boundVideo.removeEventListener?.('loadeddata', onVideoReady);
      boundVideo.removeEventListener?.('playing', onVideoReady);
      boundVideo = null;
    }

    function ensurePlayerObserver(player) {
      if (!player || player === observedPlayer) return;
      playerObserver?.disconnect?.();
      observedPlayer = player;
      if (typeof MutationObserverCtor !== 'function') return;
      playerObserver = new MutationObserverCtor(() => {
        handleAdStateCheck();
        if (!adPlaying) scheduleCaptionScan();
      });
      playerObserver.observe(player, {
        attributes: true,
        attributeFilter: ['class'],
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    function ensureMainVideoBinding(video) {
      if (!video || video === boundVideo) return;
      detachVideoListeners();
      boundVideo = video;
      boundVideo.addEventListener?.('pause', onVideoPause);
      boundVideo.addEventListener?.('seeked', onVideoSeeked);
      boundVideo.addEventListener?.('loadeddata', onVideoReady);
      boundVideo.addEventListener?.('playing', onVideoReady);
    }

    function ensureVideoAndPlayerBindings() {
      if (destroyed || !currentRoute.active) return;
      ensurePlayerObserver(findYouTubePlayer(doc));
      ensureMainVideoBinding(findYouTubeMainVideo(doc));
    }

    function handleRouteExit(nextRoute) {
      adPlaying = false;
      stageController?.bumpEpochAndPurge('session_ended', NAV_PURGE_WINDOW_MS, { includeProbe: false });
      stageController?.setSuppressed(false, { adPlaying: false });
      stageController?.setInCall(false, { videoId: '' });
      detachVideoListeners();
      playerObserver?.disconnect?.();
      observedPlayer = null;
      currentRoute = nextRoute;
      emitCallStatus(true);
    }

    function handleRouteActivate(nextRoute, switchedFromActive) {
      adPlaying = false;
      currentRoute = nextRoute;
      stageController?.setInCall(true, { videoId: currentRoute.videoId });
      if (switchedFromActive) {
        stageController?.bumpEpochAndPurge('video_switched', NAV_PURGE_WINDOW_MS, { includeProbe: false });
      }
      stageController?.setSuppressed(false, { adPlaying: false });
      ensureVideoAndPlayerBindings();
      handleAdStateCheck();
      emitCallStatus(true);
      scanCaptionsNow();
    }

    function syncRoute(forceStatus = false) {
      if (destroyed) return;
      const nextRoute = parseYouTubeRoute(win.location);
      const routeChanged = nextRoute.active !== currentRoute.active || nextRoute.videoId !== currentRoute.videoId;

      if (routeChanged) {
        clearPostAdTimer();
        clearNavSuppressionTimer();
        captionTracker.reset();
        captionsEnabled = false;
        if (currentRoute.active && !nextRoute.active) {
          handleRouteExit(nextRoute);
          return;
        }
        if (nextRoute.active) {
          handleRouteActivate(nextRoute, currentRoute.active && currentRoute.videoId !== nextRoute.videoId);
          return;
        }
        currentRoute = nextRoute;
      }

      if (currentRoute.active) {
        ensureVideoAndPlayerBindings();
        handleAdStateCheck();
      }
      if (forceStatus) {
        emitCallStatus(true);
      }
    }

    function onNavigateStart() {
      if (destroyed || !currentRoute.active) return;
      const startVideoId = currentRoute.videoId;
      stageController?.setSuppressed(true, { adPlaying: false });
      clearNavSuppressionTimer();
      navSuppressionTimer = setTimeoutFn(() => {
        navSuppressionTimer = null;
        if (destroyed || !currentRoute.active || adPlaying) return;
        const latestRoute = parseYouTubeRoute(win.location);
        if (latestRoute.active && latestRoute.videoId === startVideoId) {
          stageController?.setSuppressed(false, { adPlaying: false });
          emitCallStatus(true);
        }
      }, NAV_SUPPRESSION_TIMEOUT_MS);
    }

    function onNavigateFinish() {
      if (destroyed) return;
      clearNavSuppressionTimer();
      const nextRoute = parseYouTubeRoute(win.location);
      if (nextRoute.active && nextRoute.videoId === currentRoute.videoId && !adPlaying) {
        stageController?.setSuppressed(false, { adPlaying: false });
      }
      syncRoute(true);
    }

    function onPopState() {
      syncRoute(true);
    }

    function onVisibilityChange() {
      if (!doc.hidden) syncRoute(true);
    }

    function onRuntimeMessage(message, sender) {
      if (destroyed || !message || sender?.id !== chromeApi?.runtime?.id || sender?.tab) return;
      if (message.type === 'REFRESH_MEET_CALL_STATUS') {
        syncRoute(true);
      } else if (message.type === 'STAGE_CAPTURE_CONTROL') {
        stageController?.setEnabled(message.enabled === true);
      }
    }

    win.addEventListener?.('yt-navigate-start', onNavigateStart);
    win.addEventListener?.('yt-navigate-finish', onNavigateFinish);
    doc.addEventListener?.('yt-navigate-start', onNavigateStart);
    doc.addEventListener?.('yt-navigate-finish', onNavigateFinish);
    win.addEventListener?.('popstate', onPopState);
    doc.addEventListener?.('visibilitychange', onVisibilityChange);
    chromeApi?.runtime?.onMessage?.addListener?.(onRuntimeMessage);

    const pollTimer = setIntervalFn(() => {
      syncRoute(false);
    }, 1000);

    function onPageHide(event) {
      if (event?.persisted) return;
      destroy();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearPostAdTimer();
      clearNavSuppressionTimer();
      if (captionDebounceTimer) {
        clearTimeoutFn(captionDebounceTimer);
        captionDebounceTimer = null;
      }
      clearIntervalFn(pollTimer);
      playerObserver?.disconnect?.();
      playerObserver = null;
      observedPlayer = null;
      detachVideoListeners();
      captionTracker.reset();
      stageController?.destroy();
      win.removeEventListener?.('yt-navigate-start', onNavigateStart);
      win.removeEventListener?.('yt-navigate-finish', onNavigateFinish);
      doc.removeEventListener?.('yt-navigate-start', onNavigateStart);
      doc.removeEventListener?.('yt-navigate-finish', onNavigateFinish);
      win.removeEventListener?.('popstate', onPopState);
      win.removeEventListener?.('pagehide', onPageHide);
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
      chromeApi?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    }

    win.addEventListener?.('pagehide', onPageHide);

    syncRoute(true);

    return {
      syncRoute,
      handleAdStateCheck,
      scanCaptionsNow,
      onNavigateStart,
      onNavigateFinish,
      stageController,
      captionTracker,
      getState: () => ({
        route: { ...currentRoute },
        adPlaying,
        captionsEnabled,
        stage: stageController?.getStageState() ?? null,
      }),
      destroy,
    };
  }

  globalThis.__KeyleafYouTubeInternals = {
    parseYouTubeRoute,
    findYouTubePlayer,
    findYouTubeMainVideo,
    isYouTubeAdPlaying,
    readYouTubeTitle,
    readYouTubeSpeaker,
    readYouTubeCaptionText,
    createYouTubeCaptionTracker,
    startYouTubeCompanion,
    POST_AD_SETTLE_MS,
    AD_PURGE_WINDOW_MS,
    NAV_PURGE_WINDOW_MS,
  };

  if (
    !globalThis.__KeyleafDisableAutoMount &&
    !globalThis.__KeyleafYouTubeMounted &&
    typeof document !== 'undefined' &&
    typeof window !== 'undefined'
  ) {
    globalThis.__KeyleafYouTubeMounted = true;
    startYouTubeCompanion();
  }
})();
