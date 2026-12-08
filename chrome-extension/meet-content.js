(() => {
  'use strict';

  const ROOT_ID = 'vn-meet-companion-root';
  const POS_STORAGE_KEY = 'keyleaf_meet_pill_pos_v1';
  const LEGACY_POS_STORAGE_KEY = 'voicenote_meet_pill_pos_v1';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  async function readStorageWithLegacyFallback(storageArea, primaryKey, legacyKey) {
    if (!storageArea || typeof storageArea.get !== 'function') {
      return { value: undefined, migratedFromLegacy: false };
    }
    const primaryRes = await Promise.resolve(storageArea.get(primaryKey));
    if (primaryRes && primaryRes[primaryKey] !== undefined && primaryRes[primaryKey] !== null) {
      return { value: primaryRes[primaryKey], migratedFromLegacy: false };
    }
    const legacyRes = await Promise.resolve(storageArea.get(legacyKey));
    if (legacyRes && legacyRes[legacyKey] !== undefined && legacyRes[legacyKey] !== null) {
      return { value: legacyRes[legacyKey], migratedFromLegacy: true };
    }
    return { value: undefined, migratedFromLegacy: false };
  }

  const MEET_CODE_REGEX = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:[/?#]|$)/i;
  const CAPTION_REGION_SELECTORS = [
    '[role="region"][aria-label*="caption" i]',
    '[role="region"][aria-label*="subtitles" i]',
    '[role="region"][aria-label*="phụ đề" i]',
    '[jsname="dsQV7c"]',
    '[jsname="tgaKEf"]',
    '[jsname="dsyhDe"]',
    '.a4cQT',
  ];
  const SPEAKER_SELECTORS = [
    '[data-speaker-name]',
    '[data-sender-name]',
    '.NWpY1d',
    '.zs7s8d',
    '.KcIKyf',
  ];
  const CAPTION_TEXT_SELECTORS = [
    '[data-caption-text]',
    '.bh44bd',
    '.VbkSUe',
    '.iTTPOb',
    '.ygicle',
  ];

  function hasJoinedCall(doc, captionEvidence) {
    if (captionEvidence) return true;
    const controls = doc.querySelectorAll('button[aria-label*="Leave call" i], button[data-tooltip*="Leave call" i], button[aria-label*="Leave meeting" i], button[aria-label*="R?i kh?i cu?c g?i" i], button[aria-label*="??????"]');
    if (Array.from(controls).some((button) => button.getClientRects().length)) return true;
    const icons = doc.querySelectorAll('button i, button .google-symbols, button .material-icons');
    return Array.from(icons).some((icon) => icon.textContent.trim() === 'call_end' &&
      icon.closest('button')?.getClientRects().length);
  }

  function normalizeWhitespace(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim();
  }

  function extractMeetCallCode(pathname, doc) {
    const match = typeof pathname === 'string' ? pathname.match(MEET_CODE_REGEX) : null;
    if (match && match[1]) {
      return match[1].toLowerCase();
    }
    if (doc && typeof doc.querySelector === 'function') {
      const codeNode = doc.querySelector('[data-meeting-code]');
      if (codeNode) {
        const attr = normalizeWhitespace(codeNode.getAttribute('data-meeting-code') || '');
        if (attr) return attr;
      }
    }
    return '';
  }

  function isActiveMeetSession(locationObj, doc) {
    const pathname = (locationObj && locationObj.pathname) || '';
    if (MEET_CODE_REGEX.test(pathname) || pathname.startsWith('/lookup/')) {
      return true;
    }
    if (!doc || typeof doc.querySelector !== 'function') {
      return false;
    }
    return Boolean(
      doc.querySelector(
        '[data-meeting-code], button[aria-label*="Leave call" i], button[aria-label*="Rời khỏi cuộc gọi" i]',
      ),
    );
  }

  function readCleanTextExcludingControls(el) {
    if (!el) return '';
    if (!el.querySelector || !el.querySelector('button, [role="button"]')) {
      return normalizeWhitespace(el.textContent || '');
    }
    const clone = el.cloneNode(true);
    for (const ctrl of clone.querySelectorAll('button, [role="button"], [aria-hidden="true"]')) {
      ctrl.remove();
    }
    return normalizeWhitespace(clone.textContent || '');
  }

  function extractCaptionTurnsFromRoot(doc, turnIdMap, nextIdCounter) {
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      return { regionsFound: false, turns: [] };
    }

    const regions = [];
    const seenRegions = new Set();
    for (const sel of CAPTION_REGION_SELECTORS) {
      for (const node of doc.querySelectorAll(sel)) {
        if (seenRegions.has(node)) continue;
        if (node.closest && node.closest(`#${ROOT_ID}, [role="dialog"], nav, header`)) {
          continue;
        }
        seenRegions.add(node);
        regions.push(node);
      }
    }

    if (regions.length === 0) {
      return { regionsFound: false, turns: [] };
    }

    const turns = [];
    const seenTurnNodes = new Set();

    function getOrAssignTurnId(turnNode) {
      let id = turnIdMap.get(turnNode);
      if (!id) {
        nextIdCounter.value += 1;
        id = `meet-turn-${nextIdCounter.value}`;
        turnIdMap.set(turnNode, id);
      }
      return id;
    }

    for (const region of regions) {
      let matchedExplicit = false;

      for (const speakerSel of SPEAKER_SELECTORS) {
        const speakerNodes = region.querySelectorAll(speakerSel);
        for (const speakerEl of speakerNodes) {
          const turnContainer = speakerEl.parentElement && speakerEl.parentElement.parentElement
            ? (speakerEl.closest('[jscontroller], [data-turn-id]') || speakerEl.parentElement)
            : speakerEl.parentElement;
          if (!turnContainer || seenTurnNodes.has(turnContainer)) continue;

          const speaker =
            normalizeWhitespace(
              speakerEl.getAttribute('data-speaker-name') ||
                speakerEl.getAttribute('data-sender-name') ||
                '',
            ) || readCleanTextExcludingControls(speakerEl);

          let text = '';
          for (const textSel of CAPTION_TEXT_SELECTORS) {
            const textNodes = turnContainer.querySelectorAll(textSel);
            if (textNodes.length > 0) {
              text = Array.from(textNodes)
                .map((n) => readCleanTextExcludingControls(n))
                .filter(Boolean)
                .join(' ');
              if (text) break;
            }
          }

          if (!text) {
            const clone = turnContainer.cloneNode(true);
            for (const sp of clone.querySelectorAll(speakerSel)) {
              sp.remove();
            }
            text = readCleanTextExcludingControls(clone);
          }

          if (text) {
            seenTurnNodes.add(turnContainer);
            matchedExplicit = true;
            turns.push({
              lineId: getOrAssignTurnId(turnContainer),
              speaker: speaker || 'Speaker',
              text,
            });
          }
        }
      }

      if (matchedExplicit) continue;

      // Structural fallback for un-classed semantic caption regions:
      // inspect child containers that hold [speaker label + spoken text].
      const candidates = region.children ? Array.from(region.children) : [];
      for (const candidate of candidates) {
        if (seenTurnNodes.has(candidate)) continue;
        if (candidate.tagName === 'BUTTON' || candidate.getAttribute('role') === 'button') {
          continue;
        }
        const blockChildren = Array.from(candidate.children || []).filter(
          (ch) => ch.tagName !== 'BUTTON' && ch.getAttribute('role') !== 'button',
        );
        if (blockChildren.length >= 2) {
          const firstText = readCleanTextExcludingControls(blockChildren[0]);
          const restText = blockChildren
            .slice(1)
            .map((ch) => readCleanTextExcludingControls(ch))
            .filter(Boolean)
            .join(' ');
          if (firstText && restText && firstText.length <= 64) {
            seenTurnNodes.add(candidate);
            turns.push({
              lineId: getOrAssignTurnId(candidate),
              speaker: firstText,
              text: restText,
            });
          }
        }
      }
    }

    return { regionsFound: true, turns };
  }

  function createSvgIcon(paths, size = 16) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const spec of paths) {
      const el = document.createElementNS(SVG_NS, spec.tag);
      for (const [k, v] of Object.entries(spec.attrs)) {
        el.setAttribute(k, v);
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function buildGripIcon() {
    return createSvgIcon(
      [
        { tag: 'circle', attrs: { cx: '9', cy: '6', r: '1' } },
        { tag: 'circle', attrs: { cx: '15', cy: '6', r: '1' } },
        { tag: 'circle', attrs: { cx: '9', cy: '12', r: '1' } },
        { tag: 'circle', attrs: { cx: '15', cy: '12', r: '1' } },
        { tag: 'circle', attrs: { cx: '9', cy: '18', r: '1' } },
        { tag: 'circle', attrs: { cx: '15', cy: '18', r: '1' } },
      ],
      16,
    );
  }

  const KEYLEAF_MARK_PATH =
    'M 44.197 306 A 261.803 261.803 0 0 1 306 44.197 L 429.607 44.197 A 38.197 38.197 0 0 1 467.803 82.393 L 467.803 206 A 261.803 261.803 0 0 1 206 467.803 L 112.805 467.803 A 14.59 14.59 0 0 1 102.488 442.897 L 255.911 289.474 A 61.803 61.803 0 1 0 222.526 256.089 L 69.103 409.512 A 14.59 14.59 0 0 1 44.197 399.195 Z';

  function buildKeyleafMarkIcon(size = 18) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 512 512');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const pathEl = document.createElementNS(SVG_NS, 'path');
    pathEl.setAttribute('d', KEYLEAF_MARK_PATH);
    pathEl.setAttribute('fill', 'currentColor');
    svg.appendChild(pathEl);
    return svg;
  }

  function buildMinimizeIcon() {
    return createSvgIcon([{ tag: 'path', attrs: { d: 'M6 12h12' } }], 16);
  }

  function startMeetCompanion() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (document.getElementById(ROOT_ID)) return;

    const chromeApi = globalThis.chrome;
    const turnIdMap = new WeakMap();
    const nextIdCounter = { value: Math.floor(Date.now() % 100000) };
    const sentTurnCache = new Map();

    let panelOpenedInSession = false;
    let captionsActive = false;
    let captionEvidence = false;
    let joinedCall = false;
    let minimized = false;
    let posTop = 16;
    let posRight = 16;
    let statusHintTimer = null;

    const root = document.createElement('aside');
    root.id = ROOT_ID;
    root.setAttribute('aria-label', 'Keyleaf for Google Meet');
    root.hidden = true;

    const pill = document.createElement('div');
    pill.className = 'vn-meet-pill';

    const dragBtn = document.createElement('button');
    dragBtn.type = 'button';
    dragBtn.className = 'vn-meet-icon-btn vn-meet-drag-btn';
    dragBtn.setAttribute('aria-label', 'Move Keyleaf bar');
    dragBtn.title = 'Move Keyleaf bar';
    dragBtn.appendChild(buildGripIcon());

    const brand = document.createElement('div');
    brand.className = 'vn-meet-brand';

    const brandMark = document.createElement('span');
    brandMark.className = 'vn-meet-brand-mark';
    brandMark.appendChild(buildKeyleafMarkIcon(18));

    const statusStack = document.createElement('div');
    statusStack.className = 'vn-meet-status-stack';

    const titleEl = document.createElement('span');
    titleEl.className = 'vn-meet-title';
    titleEl.textContent = 'Keyleaf';

    const substatusEl = document.createElement('span');
    substatusEl.className = 'vn-meet-substatus';
    const dotEl = document.createElement('span');
    dotEl.className = 'vn-meet-dot';
    dotEl.setAttribute('aria-hidden', 'true');
    const substatusTextEl = document.createElement('span');
    substatusTextEl.textContent = 'Ready for call';
    substatusEl.append(dotEl, substatusTextEl);

    statusStack.append(titleEl, substatusEl);
    brand.append(brandMark, statusStack);

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'vn-meet-primary-btn';
    openBtn.textContent = 'Take Notes';
    openBtn.setAttribute('aria-label', 'Take notes in Keyleaf side panel');

    const minimizeBtn = document.createElement('button');
    minimizeBtn.type = 'button';
    minimizeBtn.className = 'vn-meet-icon-btn';
    minimizeBtn.setAttribute('aria-label', 'Minimize Keyleaf bar');
    minimizeBtn.title = 'Minimize';
    minimizeBtn.appendChild(buildMinimizeIcon());

    pill.append(dragBtn, brand, openBtn, minimizeBtn);

    const launcherBtn = document.createElement('button');
    launcherBtn.type = 'button';
    launcherBtn.className = 'vn-meet-launcher';
    launcherBtn.hidden = true;
    launcherBtn.setAttribute('aria-label', 'Show Keyleaf bar');
    launcherBtn.title = 'Show Keyleaf';
    const launcherMark = document.createElement('span');
    launcherMark.className = 'vn-meet-brand-mark';
    launcherMark.appendChild(buildKeyleafMarkIcon(18));
    const launcherLabel = document.createElement('span');
    launcherLabel.textContent = 'Keyleaf';
    launcherBtn.append(launcherMark, launcherLabel);

    root.append(pill, launcherBtn);
    (document.body || document.documentElement).appendChild(root);

    function clampPosition(topVal, rightVal) {
      const maxRight = Math.max(8, window.innerWidth - 96);
      const maxTop = Math.max(8, window.innerHeight - 68);
      return {
        top: Math.min(maxTop, Math.max(8, Math.round(topVal))),
        right: Math.min(maxRight, Math.max(8, Math.round(rightVal))),
      };
    }

    function applyPosition(topVal, rightVal) {
      const clamped = clampPosition(topVal, rightVal);
      posTop = clamped.top;
      posRight = clamped.right;
      root.style.top = `${posTop}px`;
      root.style.right = `${posRight}px`;
    }

    function savePosition() {
      if (chromeApi && chromeApi.storage && chromeApi.storage.local) {
        try {
          const p = chromeApi.storage.local.set({
            [POS_STORAGE_KEY]: { top: posTop, right: posRight },
          });
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          // Ignore storage error.
        }
      }
    }

    if (chromeApi && chromeApi.storage && chromeApi.storage.local) {
      try {
        void readStorageWithLegacyFallback(
          chromeApi.storage.local,
          POS_STORAGE_KEY,
          LEGACY_POS_STORAGE_KEY,
        )
          .then(({ value: saved, migratedFromLegacy }) => {
            if (saved && typeof saved.top === 'number' && typeof saved.right === 'number') {
              applyPosition(saved.top, saved.right);
              if (migratedFromLegacy) {
                savePosition();
              }
            }
          })
          .catch(() => {});
      } catch {
        // Ignore storage error.
      }
    }

    function renderSubstatus(tempMessage) {
      if (tempMessage) {
        substatusEl.dataset.captions = captionsActive ? 'active' : 'idle';
        substatusTextEl.textContent = tempMessage;
        return;
      }
      if (captionsActive) {
        substatusEl.dataset.captions = 'active';
        substatusTextEl.textContent = 'Captions active';
      } else if (panelOpenedInSession) {
        substatusEl.dataset.captions = 'idle';
        substatusTextEl.textContent = 'Side panel open';
      } else {
        substatusEl.dataset.captions = 'idle';
        substatusTextEl.textContent = 'Ready for call';
      }
    }

    function showTemporaryHint(message) {
      if (statusHintTimer) clearTimeout(statusHintTimer);
      renderSubstatus(message);
      statusHintTimer = setTimeout(() => {
        statusHintTimer = null;
        renderSubstatus();
      }, 4000);
    }

    function sendRuntimeMessage(payload, callback) {
      if (!chromeApi || !chromeApi.runtime || typeof chromeApi.runtime.sendMessage !== 'function') {
        if (callback) callback(null);
        return;
      }
      try {
        chromeApi.runtime.sendMessage(payload, (response) => {
          if (chromeApi.runtime.lastError) {
            if (callback) callback(null);
            return;
          }
          if (callback) callback(response);
        });
      } catch {
        if (callback) callback(null);
      }
    }

    openBtn.addEventListener('click', () => {
      const callCode = extractMeetCallCode(window.location.pathname, document);
      const callTitle = normalizeWhitespace(document.title.replace(/\s*-\s*Google Meet.*$/i, ''));
      sendRuntimeMessage(
        {
          type: 'OPEN_SIDE_PANEL',
          inCall: hasJoinedCall(document, captionsActive && captionEvidence),
          callCode,
          callTitle,
        },
        (res) => {
          if (res && res.ok) {
            panelOpenedInSession = true;
            openBtn.textContent = 'Open Keyleaf';
            openBtn.setAttribute('aria-label', 'Open Keyleaf in side panel');
            renderSubstatus();
          } else {
            showTemporaryHint('Select Keyleaf in toolbar');
          }
        },
      );
    });

    minimizeBtn.addEventListener('click', () => {
      minimized = true;
      pill.hidden = true;
      launcherBtn.hidden = false;
      launcherBtn.focus();
    });

    launcherBtn.addEventListener('click', () => {
      minimized = false;
      launcherBtn.hidden = true;
      pill.hidden = false;
      openBtn.focus();
    });

    // Smooth pointer dragging using compositor transform during move.
    let dragState = null;
    dragBtn.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        baseTop: posTop,
        baseRight: posRight,
      };
      try {
        dragBtn.setPointerCapture(event.pointerId);
      } catch {
        // Ignore pointer capture failure.
      }
    });

    dragBtn.addEventListener('pointermove', (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;
      root.style.transform = `translate3d(${Math.round(dx)}px, ${Math.round(dy)}px, 0)`;
    });

    function finishDrag(event) {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;
      root.style.transform = '';
      applyPosition(dragState.baseTop + dy, dragState.baseRight - dx);
      savePosition();
      dragState = null;
    }

    dragBtn.addEventListener('pointerup', finishDrag);
    dragBtn.addEventListener('pointercancel', finishDrag);

    // Keyboard nudging on drag handle for accessibility.
    dragBtn.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 32 : 16;
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        applyPosition(posTop - step, posRight);
        savePosition();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        applyPosition(posTop + step, posRight);
        savePosition();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        applyPosition(posTop, posRight + step);
        savePosition();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        applyPosition(posTop, posRight - step);
        savePosition();
      }
    });

    window.addEventListener('resize', () => {
      applyPosition(posTop, posRight);
    });

    function syncSessionVisibility() {
      const active = isActiveMeetSession(window.location, document);
      root.hidden = !active;
      if (active) {
        pill.hidden = minimized;
        launcherBtn.hidden = !minimized;
      }
      const callCode = extractMeetCallCode(window.location.pathname, document);
      const callTitle = normalizeWhitespace(document.title.replace(/\s*-\s*Google Meet.*$/i, ''));
      joinedCall = active && hasJoinedCall(document, captionsActive && captionEvidence);
      sendRuntimeMessage(
        {
          type: 'MEET_CALL_STATUS',
          inCall: joinedCall,
          captionsEnabled: captionsActive,
          callCode,
          callTitle,
        },
        (res) => {
          if (res && res.panelOpened && !panelOpenedInSession) {
            panelOpenedInSession = true;
            openBtn.textContent = 'Open Keyleaf';
            openBtn.setAttribute('aria-label', 'Open Keyleaf in side panel');
            renderSubstatus();
          }
        },
      );
    }

    function scanCaptionsNow() {
      if (root.hidden) return;
      const result = extractCaptionTurnsFromRoot(document, turnIdMap, nextIdCounter);
      const nextActive = result.regionsFound;
      const captionsChanged = nextActive !== captionsActive;
      captionEvidence = nextActive && (captionEvidence || result.turns.length > 0);
      if (captionsChanged) {
        captionsActive = nextActive;
        renderSubstatus();
      }
      if (captionsChanged || joinedCall !== hasJoinedCall(document, captionsActive && captionEvidence)) {
        syncSessionVisibility();
      }
      if (result.turns.length === 0) return;

      const callCode = extractMeetCallCode(window.location.pathname, document);
      const now = Date.now();

      for (const turn of result.turns) {
        const signature = `${turn.speaker}::${turn.text}`;
        if (sentTurnCache.get(turn.lineId) === signature) {
          continue;
        }
        sentTurnCache.set(turn.lineId, signature);
        if (sentTurnCache.size > 200) {
          const oldestKey = sentTurnCache.keys().next().value;
          if (oldestKey) sentTurnCache.delete(oldestKey);
        }
        sendRuntimeMessage({
          type: 'MEET_CAPTION_LINE',
          line: {
            lineId: turn.lineId,
            speaker: turn.speaker,
            text: turn.text,
            timestampMs: now,
            callCode,
          },
        });
      }
    }

    let captionDebounceTimer = null;
    const observer = new MutationObserver((mutations) => {
      let relevant = false;
      for (const m of mutations) {
        if (m.target && m.target.closest && m.target.closest(`#${ROOT_ID}`)) {
          continue;
        }
        relevant = true;
        break;
      }
      if (!relevant) return;
      if (captionDebounceTimer) return;
      captionDebounceTimer = setTimeout(() => {
        captionDebounceTimer = null;
        scanCaptionsNow();
      }, 250);
    });

    observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    let lastHref = window.location.href;
    setInterval(() => {
      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        captionsActive = false;
        captionEvidence = false;
        syncSessionVisibility();
      } else if (root.hidden && isActiveMeetSession(window.location, document)) {
        syncSessionVisibility();
      } else if (!root.hidden && joinedCall !== hasJoinedCall(document, captionsActive && captionEvidence)) {
        syncSessionVisibility();
      }
    }, 1200);

    window.addEventListener('popstate', syncSessionVisibility);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncSessionVisibility(); });
    applyPosition(posTop, posRight);
    syncSessionVisibility();
    scanCaptionsNow();
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.__KeyleafMeetContentInternals = {
      POS_STORAGE_KEY,
      LEGACY_POS_STORAGE_KEY,
      extractMeetCallCode,
    hasJoinedCall,
      isActiveMeetSession,
      extractCaptionTurnsFromRoot,
      readStorageWithLegacyFallback,
    };
    if (!globalThis.__KeyleafDisableAutoMount && typeof document !== 'undefined') {
      startMeetCompanion();
    }
  }
})();
