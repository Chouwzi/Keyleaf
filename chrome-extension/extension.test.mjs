import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const UX_RULES_PATH = path.join(REPO_ROOT, 'contracts', 'lexicon', 'ux-rules.json');

let passed = 0;

function runTest(name, fn) {
  try {
    const maybePromise = fn();
    if (maybePromise && typeof maybePromise.then === 'function') {
      return maybePromise.then(() => {
        passed += 1;
        console.log(`  PASS  ${name}`);
      });
    }
    passed += 1;
    console.log(`  PASS  ${name}`);
    return Promise.resolve();
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    throw err;
  }
}

function loadCanonicalUxRules() {
  const parsed = JSON.parse(fs.readFileSync(UX_RULES_PATH, 'utf8'));
  assert.ok(Array.isArray(parsed.bannedJargon), 'Expected bannedJargon array in contracts/lexicon/ux-rules.json');
  const rules = parsed.bannedJargon.map((entry) => {
    assert.equal(typeof entry.term, 'string');
    assert.equal(typeof entry.source, 'string');
    assert.equal(typeof entry.flags, 'string');
    return { term: entry.term, pattern: new RegExp(entry.source, entry.flags) };
  });

  assert.equal(typeof parsed.bannedEmoji?.source, 'string', 'Expected bannedEmoji.source in contracts/lexicon/ux-rules.json');
  assert.equal(typeof parsed.bannedEmoji?.flags, 'string', 'Expected bannedEmoji.flags in contracts/lexicon/ux-rules.json');
  const emojiRegex = new RegExp(parsed.bannedEmoji.source, parsed.bannedEmoji.flags);

  assert.ok(rules.length >= 90, `Expected >= 90 jargon rules from contracts/lexicon/ux-rules.json, got ${rules.length}`);
  return { rules, emojiRegex };
}

function readPngInfo(filePath) {
  const buf = fs.readFileSync(filePath);
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(buf.length > 64, `${filePath} is unexpectedly small`);
  assert.ok(buf.subarray(0, 8).equals(pngSig), `${filePath} missing valid PNG header`);
  const chunkType = buf.subarray(12, 16).toString('ascii');
  assert.equal(chunkType, 'IHDR', `${filePath} missing IHDR chunk`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  return { width, height, bitDepth, colorType, byteLength: buf.length };
}

function extractHtmlVisibleTextAndAttrs(html) {
  // Remove elements marked with data-lecture-content="true" before chrome jargon scan
  const withoutLectureContent = html.replace(
    /<([a-z0-9-]+)\b[^>]*\bdata-lecture-content="true"[^>]*>[\s\S]*?<\/\1>/gi,
    '',
  );
  const withoutScripts = withoutLectureContent
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');

  const pieces = [];
  for (const attrMatch of withoutScripts.matchAll(
    /\b(?:aria-label|placeholder|title|alt)\s*=\s*"([^"]+)"/gi,
  )) {
    pieces.push(attrMatch[1].trim());
  }
  const textOnly = withoutScripts
    .replace(/<[^>]+>/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  pieces.push(...textOnly);
  return pieces;
}

function extractJsUiStrings(jsSource) {
  const items = [];
  for (const m of jsSource.matchAll(
    /\.(?:textContent|title)\s*=\s*['"`]([^'"`${}]+)['"`]/g,
  )) {
    items.push(m[1].trim());
  }
  for (const m of jsSource.matchAll(
    /\.setAttribute\(\s*['"](?:aria-label|title|placeholder|alt)['"]\s*,\s*['"`]([^'"`${}]+)['"`]\s*\)/g,
  )) {
    items.push(m[1].trim());
  }
  for (const m of jsSource.matchAll(/showTemporaryHint\(\s*['"`]([^'"`]+)['"`]\s*\)/g)) {
    items.push(m[1].trim());
  }
  return items.filter(Boolean);
}

function createFakeElement(tagName, attrs = {}, children = [], text = '') {
  const el = {
    tagName: tagName.toUpperCase(),
    attributes: { ...attrs },
    children: [...children],
    parentElement: null,
    _text: text,
    getClientRects() { return [{ width: 100, height: 20 }]; },
    matches(selector) { return matchesSimpleSelectorList(this, selector); },
    contains(node) {
      for (let cursor = node; cursor; cursor = cursor.parentElement) if (cursor === this) return true;
      return false;
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name)
        ? this.attributes[name]
        : null;
    },
    get textContent() {
      if (this.children.length === 0) return this._text;
      return [this._text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' ');
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelectorList(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      function walk(node) {
        for (const ch of node.children) {
          if (matchesSimpleSelectorList(ch, selector)) out.push(ch);
          walk(ch);
        }
      }
      walk(this);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    },
    cloneNode(deep) {
      const clonedChildren = deep ? this.children.map((c) => c.cloneNode(true)) : [];
      const copy = createFakeElement(this.tagName, { ...this.attributes }, clonedChildren, this._text);
      for (const ch of copy.children) ch.parentElement = copy;
      return copy;
    },
  };
  for (const ch of el.children) {
    ch.parentElement = el;
  }
  return el;
}

function matchesSingleSelector(el, rawSel) {
  const sel = rawSel.trim();
  if (!sel) return false;
  if (sel.startsWith('#')) {
    return el.getAttribute('id') === sel.slice(1);
  }
  if (sel.startsWith('.')) {
    const classes = (el.getAttribute('class') || '').split(/\s+/);
    return classes.includes(sel.slice(1));
  }
  if (sel === '[role="region"][aria-label*="caption" i]') {
    return (
      el.getAttribute('role') === 'region' &&
      /caption/i.test(el.getAttribute('aria-label') || '')
    );
  }
  if (sel === '[role="region"][aria-label*="phụ đề" i]') {
    return (
      el.getAttribute('role') === 'region' &&
      /phụ đề/i.test(el.getAttribute('aria-label') || '')
    );
  }
  if (sel === '[role="region"][aria-label*="subtitles" i]') {
    return (
      el.getAttribute('role') === 'region' &&
      /subtitles/i.test(el.getAttribute('aria-label') || '')
    );
  }
  const attrEq = sel.match(/^\[([a-z0-9-]+)="([^"]+)"\]$/i);
  if (attrEq) {
    return el.getAttribute(attrEq[1]) === attrEq[2];
  }
  const attrPart = sel.match(/^\[([a-z0-9-]+)([\*$^])="([^"]+)"\]$/i);
  if (attrPart) {
    const value = el.getAttribute(attrPart[1]) ?? '';
    if (attrPart[2] === '$') return value.endsWith(attrPart[3]);
    if (attrPart[2] === '^') return value.startsWith(attrPart[3]);
    return value.includes(attrPart[3]);
  }
  const attrExists = sel.match(/^\[([a-z0-9-]+)\]$/i);
  if (attrExists) {
    return el.getAttribute(attrExists[1]) !== null;
  }
  return el.tagName.toLowerCase() === sel.toLowerCase();
}

function matchesSimpleSelectorList(el, selectorList) {
  return selectorList.split(',').some((part) => matchesSingleSelector(el, part));
}

async function main() {
  console.log('Running Keyleaf Chrome Extension verification suite...');
  const { rules: jargonRules, emojiRegex } = loadCanonicalUxRules();

  const manifestPath = path.join(__dirname, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  await runTest('Manifest V3 schema, permissions, host permissions, and referenced assets', () => {
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.name, 'Keyleaf for Meetings');
    assert.equal(manifest.short_name, 'Keyleaf');
    assert.equal(manifest.action?.default_title, 'Open Keyleaf');

    for (const perm of ['sidePanel', 'storage', 'activeTab', 'scripting']) {
      assert.ok(
        manifest.permissions.includes(perm),
        `manifest.permissions missing "${perm}"`,
      );
    }

    assert.ok(
      manifest.host_permissions.includes('https://meet.google.com/*'),
      'Missing Google Meet host permission',
    );
    assert.deepEqual(manifest.host_permissions, [
      'https://meet.google.com/*', 'http://127.0.0.1:5173/*', 'http://localhost:5173/*',
    ]);

    assert.equal(manifest.background?.service_worker, 'background.js');
    assert.ok(fs.existsSync(path.join(__dirname, manifest.background.service_worker)));

    assert.equal(manifest.side_panel?.default_path, 'sidepanel.html');
    assert.ok(fs.existsSync(path.join(__dirname, manifest.side_panel.default_path)));

    assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length >= 1);
    const meetCs = manifest.content_scripts[0];
    assert.ok(meetCs.matches.includes('https://meet.google.com/*'));
    assert.ok(meetCs.js.includes('meet-content.js'));
    assert.ok(meetCs.css.includes('meet-content.css'));
    const otherMeetings = manifest.content_scripts.find((entry) => entry.js.includes('meeting-captions.js'));
    assert.deepEqual(otherMeetings?.matches, [
      'https://*.zoom.us/wc/*', 'https://teams.microsoft.com/*', 'https://teams.live.com/*', 'https://teams.cloud.microsoft/*',
    ]);
    assert.ok(![...manifest.host_permissions, ...manifest.content_scripts.flatMap(({ matches }) => matches)]
      .some((pattern) => pattern === '<all_urls>' || /^https?:\/\/\*\//.test(pattern)));
    for (const content of manifest.content_scripts) {
      for (const rel of [...content.js, ...(content.css ?? [])]) {
        assert.ok(fs.existsSync(path.join(__dirname, rel)), `Missing content script file: ${rel}`);
      }
    }

    for (const size of [16, 32, 48, 128]) {
      const iconRel = manifest.icons?.[String(size)];
      assert.equal(iconRel, `icons/icon-${size}.png`);
      assert.equal(manifest.action?.default_icon?.[String(size)], `icons/icon-${size}.png`);
      const iconFull = path.join(__dirname, iconRel);
      assert.ok(fs.existsSync(iconFull), `Missing icon ${iconRel}`);
      const info = readPngInfo(iconFull);
      assert.equal(info.width, size);
      assert.equal(info.height, size);
      assert.equal(info.bitDepth, 8);
      assert.equal(info.colorType, 6);
    }
  });

  await runTest('JavaScript syntax passes `node --check` across all scripts', () => {
    const scripts = [
      'background.js',
      'meet-content.js',
      'meeting-captions.js',
      'sidepanel.js',
      'scripts/generate-icons.mjs',
      'extension.test.mjs',
    ];
    for (const rel of scripts) {
      const full = path.join(__dirname, rel);
      assert.ok(fs.existsSync(full), `Missing script ${rel}`);
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    }
  });

  await runTest('Zero emojis across all extension source and documentation files', () => {
    const textFiles = [
      'manifest.json',
      'background.js',
      'meet-content.js',
      'meeting-captions.js',
      'meet-content.css',
      'sidepanel.html',
      'sidepanel.css',
      'sidepanel.js',
      'README.md',
    ];
    for (const rel of textFiles) {
      const content = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      const regex = new RegExp(emojiRegex.source, 'gu');
      const hits = content.match(regex) || [];
      assert.deepEqual(hits, [], `Banned emoji found in ${rel}: ${hits.join(', ')}`);
    }
  });

  await runTest('Zero banned jargon in manifest, sidepanel.html, and JS UI strings', () => {
    const manifestStrings = [
      manifest.name,
      manifest.short_name,
      manifest.description,
      manifest.action?.default_title || '',
    ];
    const sidepanelHtml = fs.readFileSync(path.join(__dirname, 'sidepanel.html'), 'utf8');
    const htmlStrings = extractHtmlVisibleTextAndAttrs(sidepanelHtml);
    const meetJsStrings = extractJsUiStrings(
      fs.readFileSync(path.join(__dirname, 'meet-content.js'), 'utf8'),
    );
    const sidepanelJsStrings = extractJsUiStrings(
      fs.readFileSync(path.join(__dirname, 'sidepanel.js'), 'utf8'),
    );

    const allUiStrings = [
      ...manifestStrings.map((text) => ({ source: 'manifest.json', text })),
      ...htmlStrings.map((text) => ({ source: 'sidepanel.html', text })),
      ...meetJsStrings.map((text) => ({ source: 'meet-content.js', text })),
      ...sidepanelJsStrings.map((text) => ({ source: 'sidepanel.js', text })),
    ];

    assert.ok(allUiStrings.length >= 20, 'Expected sufficient extracted UI strings');

    for (const { source, text } of allUiStrings) {
      for (const rule of jargonRules) {
        assert.equal(
          rule.pattern.test(text),
          false,
          `Banned jargon "${rule.term}" found in ${source}: "${text}"`,
        );
      }
    }
  });

  await runTest('Flat design, >=44px interactive controls, iframe permissions, and reduced-motion CSS', () => {
    const meetCss = fs.readFileSync(path.join(__dirname, 'meet-content.css'), 'utf8');
    const sidepanelCss = fs.readFileSync(path.join(__dirname, 'sidepanel.css'), 'utf8');
    const sidepanelHtml = fs.readFileSync(path.join(__dirname, 'sidepanel.html'), 'utf8');
    const sidepanelJs = fs.readFileSync(path.join(__dirname, 'sidepanel.js'), 'utf8');

    for (const [name, css] of [
      ['meet-content.css', meetCss],
      ['sidepanel.css', sidepanelCss],
    ]) {
      assert.equal(/gradient\(/i.test(css), false, `CSS gradient forbidden in ${name}`);
      assert.equal(/transition\s*:\s*all\b/i.test(css), false, `transition: all forbidden in ${name}`);
      assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
      assert.match(css, /min-height:\s*4[48]px/);
    }

    assert.equal(/<select[\s>]/i.test(sidepanelHtml), false);
    assert.equal(/type=["'](?:checkbox|range)["']/i.test(sidepanelHtml), false);
    assert.doesNotMatch(sidepanelHtml, /allow="microphone/);
    assert.match(sidepanelJs, /if \(canConnect\) frameEl\?\.setAttribute\('allow', 'microphone; display-capture; clipboard-write'\)/);
    assert.match(sidepanelCss, /button:disabled/);
  });

  await runTest('Background controller opens Side Panel synchronously and deduplicates/relays Meet captions', async () => {
    const bgCode = fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8');
    const sandbox = { globalThis: {}, console, Date, Promise, Math, Number, Array, Object, Boolean, String };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(bgCode, sandbox);

    const createController = sandbox.__KeyleafCreateBackgroundController;
    assert.equal(typeof createController, 'function');

    const broadcasted = [];
    const openedTargets = [];
    let panelBehavior = null;
    const sessionMem = {};

    const tabListeners = {};
    const fakeChrome = {
      tabs: {
        onRemoved: { addListener: (listener) => { tabListeners.removed = listener; } },
        onUpdated: { addListener: (listener) => { tabListeners.updated = listener; } },
      },
      sidePanel: {
        setPanelBehavior(opts) {
          panelBehavior = opts;
          return Promise.resolve();
        },
        open(target) {
          openedTargets.push(target);
          return Promise.resolve();
        },
      },
      storage: {
        session: {
          get: async (key) => ({ [key]: sessionMem[key] }),
          set: async (obj) => {
            Object.assign(sessionMem, obj);
          },
        },
      },
      runtime: {
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener() {} },
        sendMessage(msg) {
          broadcasted.push(msg);
          return Promise.resolve();
        },
      },
    };

    const controller = createController(fakeChrome);
    controller.install();
    assert.deepEqual(JSON.parse(JSON.stringify(panelBehavior)), { openPanelOnActionClick: true });

    // 1. OPEN_SIDE_PANEL must call chrome.sidePanel.open synchronously in the turn
    let openResp = null;
    const asyncKeepChannel = controller.handleRuntimeMessage(
      { type: 'OPEN_SIDE_PANEL', callCode: 'abc-defg-hij', callTitle: 'Linear Algebra' },
      { tab: { id: 77, windowId: 5 } },
      (res) => {
        openResp = res;
      },
    );
    assert.equal(asyncKeepChannel, true);
    assert.deepEqual(
      JSON.parse(JSON.stringify(openedTargets)),
      [{ tabId: 77 }],
      'sidePanel.open must run synchronously',
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(JSON.parse(JSON.stringify(openResp)), { ok: true, panelOpened: true });

    // 2. Streaming MEET_CAPTION_LINE updates in-place on matching lineId and deduplicates repeats
    await new Promise((resolve) => {
      controller.handleRuntimeMessage(
        {
          type: 'MEET_CAPTION_LINE',
          line: {
            lineId: 'turn-1',
            speaker: 'Prof. Tran',
            text: 'Eigenvalues satisfy',
            timestampMs: 1000,
          },
        },
        { tab: { id: 77 } },
        resolve,
      );
    });

    await new Promise((resolve) => {
      controller.handleRuntimeMessage(
        {
          type: 'MEET_CAPTION_LINE',
          line: {
            lineId: 'turn-1',
            speaker: 'Prof. Tran',
            text: 'Eigenvalues satisfy Av = lambda v.',
            timestampMs: 1200,
          },
        },
        { tab: { id: 77 } },
        resolve,
      );
    });

    // Identical repeat should be ignored
    let dupResp = null;
    await new Promise((resolve) => {
      controller.handleRuntimeMessage(
        {
          type: 'MEET_CAPTION_LINE',
          line: {
            lineId: 'turn-1',
            speaker: 'Prof. Tran',
            text: 'Eigenvalues satisfy Av = lambda v.',
            timestampMs: 1300,
          },
        },
        { tab: { id: 77 } },
        (res) => {
          dupResp = res;
          resolve();
        },
      );
    });
    assert.deepEqual(JSON.parse(JSON.stringify(dupResp)), { ok: true, stored: false });

    const stateResp = await new Promise((resolve) => {
      controller.handleRuntimeMessage({ type: 'GET_MEET_STATE' }, {}, resolve);
    });
    assert.equal(stateResp.captions.length, 1);
    assert.equal(stateResp.captions[0].speaker, 'Prof. Tran');
    assert.equal(stateResp.captions[0].text, 'Eigenvalues satisfy Av = lambda v.');
    assert.ok(broadcasted.some((m) => m.type === 'MEET_CAPTION_LINE'));
    assert.ok(sessionMem.keyleaf_meet_state_v1, 'Expected session state written under keyleaf_meet_state_v1');

    const request = (message, id, windowId = 5) => new Promise((resolve) => {
      controller.handleRuntimeMessage(message, id ? { tab: { id, windowId } } : {}, resolve);
    });
    const teamLine = { type: 'MEET_CAPTION_LINE', provider: 'teams', line: { lineId: 'teams-1', speaker: 'An', text: 'Meeting update' } };
    const [teamsJoined, teamsCaption] = await Promise.all([
      request({ type: 'MEET_CALL_STATUS', inCall: true, provider: 'teams' }, 88, 6),
      request(teamLine, 88, 6),
    ]);
    assert.equal(teamsJoined.ok, true);
    assert.equal(teamsCaption.stored, true);
    assert.equal((await request(teamLine, 77)).stored, false);
    await request({ type: 'MEET_CALL_STATUS', inCall: false, provider: 'meet' }, 77);
    const teamsState = await request({ type: 'GET_MEET_STATE' });
    assert.equal(teamsState.callStatus.provider, 'teams');
    assert.equal(teamsState.callStatus.inCall, true);
    assert.equal(teamsState.callStatus.windowId, 6);
    assert.deepEqual(Array.from(teamsState.captions, (entry) => entry.speaker), ['An']);
    const meetingClears = broadcasted.filter((event) => event.type === 'MEET_CAPTIONS_CLEARED');
    assert.equal(meetingClears.at(-1).callStatus.windowId, 6);
    assert.equal((await request({ type: 'CLEAR_MEET_CAPTIONS', windowId: 5 })).ok, false);
    assert.equal((await request({ type: 'GET_MEET_STATE' })).captions.length, 1);
    tabListeners.updated(77, { status: 'loading' });
    tabListeners.updated(88, { status: 'complete' });
    assert.equal((await request({ type: 'GET_MEET_STATE' })).callStatus.inCall, true);
    tabListeners.updated(88, { status: 'loading' });
    assert.equal((await request({ type: 'GET_MEET_STATE' })).callStatus.inCall, false);
    await request({ type: 'MEET_CALL_STATUS', inCall: true, provider: 'teams' }, 88, 6);
    tabListeners.removed(88);
    assert.equal((await request({ type: 'GET_MEET_STATE' })).callStatus.inCall, false);
    assert.equal((await request(teamLine, 88, 6)).stored, false);

    // 3. One-time legacy storage read-fallback migrates voicenote_meet_state_v1 -> keyleaf_meet_state_v1
    const legacySessionMem = {
      voicenote_meet_state_v1: {
        callStatus: { inCall: true, callCode: 'leg-acyy-123' },
        captions: [
          { lineId: 'legacy-1', speaker: 'Dr. Legacy', text: 'Migrated caption', timestampMs: 500 },
        ],
      },
    };
    const legacyController = createController({
      ...fakeChrome,
      storage: {
        session: {
          get: async (key) => ({ [key]: legacySessionMem[key] }),
          set: async (obj) => {
            Object.assign(legacySessionMem, obj);
          },
        },
      },
    });
    const migratedState = await new Promise((resolve) => {
      legacyController.handleRuntimeMessage({ type: 'GET_MEET_STATE' }, {}, resolve);
    });
    assert.equal(migratedState.callStatus.callCode, 'leg-acyy-123');
    assert.equal(migratedState.captions.length, 1);
    assert.equal(migratedState.captions[0].text, 'Migrated caption');
    assert.equal(
      legacySessionMem.keyleaf_meet_state_v1?.callStatus?.callCode,
      'leg-acyy-123',
      'Legacy session state must migrate to keyleaf_meet_state_v1 on read',
    );
  });

  await runTest('Meet content script detects active call routes and extracts live captions resiliently', async () => {
    const contentCode = fs.readFileSync(path.join(__dirname, 'meet-content.js'), 'utf8');
    const sandbox = {
      globalThis: { __KeyleafDisableAutoMount: true },
      console,
      Date,
      Promise,
      Math,
      WeakMap,
      Map,
      Set,
      Array,
      Object,
      Boolean,
      String,
    };
    sandbox.globalThis = sandbox;
    sandbox.__KeyleafDisableAutoMount = true;
    vm.runInNewContext(contentCode, sandbox);

    const internals = sandbox.__KeyleafMeetContentInternals;
    assert.ok(internals);
    assert.equal(internals.POS_STORAGE_KEY, 'keyleaf_meet_pill_pos_v1');
    assert.equal(internals.LEGACY_POS_STORAGE_KEY, 'voicenote_meet_pill_pos_v1');

    const legacyPos = await internals.readStorageWithLegacyFallback(
      { get: async (k) => ({ [k]: k === 'voicenote_meet_pill_pos_v1' ? { top: 48, right: 24 } : undefined }) },
      internals.POS_STORAGE_KEY,
      internals.LEGACY_POS_STORAGE_KEY,
    );
    assert.deepEqual(JSON.parse(JSON.stringify(legacyPos)), {
      value: { top: 48, right: 24 },
      migratedFromLegacy: true,
    });

    const primaryPos = await internals.readStorageWithLegacyFallback(
      {
        get: async (k) => ({
          [k]:
            k === 'keyleaf_meet_pill_pos_v1'
              ? { top: 12, right: 16 }
              : { top: 99, right: 99 },
        }),
      },
      internals.POS_STORAGE_KEY,
      internals.LEGACY_POS_STORAGE_KEY,
    );
    assert.deepEqual(JSON.parse(JSON.stringify(primaryPos)), {
      value: { top: 12, right: 16 },
      migratedFromLegacy: false,
    });

    const emptyDoc = createFakeElement('html');
    assert.equal(internals.extractMeetCallCode('/abc-defg-hij', emptyDoc), 'abc-defg-hij');
    assert.equal(internals.extractMeetCallCode('/', emptyDoc), '');
    assert.equal(internals.isActiveMeetSession({ pathname: '/' }, emptyDoc), false);
    assert.equal(internals.isActiveMeetSession({ pathname: '/xyz-uvwx-rst' }, emptyDoc), true);

    // Test semantic un-classed caption region with embedded UI button ignored
    const speakerNode = createFakeElement('div', {}, [], 'Dr. Le');
    const spokenNode = createFakeElement('div', {}, [], 'Let us check convergence on step two.');
    const settingsBtn = createFakeElement('button', {}, [], 'Caption settings');
    const turnBlock = createFakeElement('div', {}, [speakerNode, spokenNode, settingsBtn]);
    const captionRegion = createFakeElement(
      'div',
      { role: 'region', 'aria-label': 'Captions' },
      [turnBlock],
    );
    const docRoot = createFakeElement('body', {}, [captionRegion]);

    const joinedByIcon = createFakeElement('button', { 'aria-label': 'Anruf verlassen' }, [createFakeElement('i', {}, [], 'call_end')]);
    assert.equal(internals.hasJoinedCall(emptyDoc, false), false);
    assert.equal(internals.hasJoinedCall({ querySelectorAll: (selector) => selector.startsWith('button i') ? joinedByIcon.children : [] }, false), true);
    assert.equal(internals.hasJoinedCall(emptyDoc, true), true);

    const turnMap = new WeakMap();
    const counter = { value: 0 };
    const firstScan = internals.extractCaptionTurnsFromRoot(docRoot, turnMap, counter);
    assert.equal(firstScan.regionsFound, true);
    assert.equal(firstScan.turns.length, 1);
    assert.equal(firstScan.turns[0].speaker, 'Dr. Le');
    assert.equal(firstScan.turns[0].text, 'Let us check convergence on step two.');

    // Mutating text in same turn node keeps identical lineId
    spokenNode._text = 'Let us check convergence on step two and three.';
    const secondScan = internals.extractCaptionTurnsFromRoot(docRoot, turnMap, counter);
    assert.equal(secondScan.turns[0].lineId, firstScan.turns[0].lineId);
    assert.equal(secondScan.turns[0].text, 'Let us check convergence on step two and three.');
  });

  await runTest('Zoom and Teams readers select active caption regions, attribute speakers and keep one line per revision', async () => {
    const vmContext = { setTimeout, clearTimeout, setInterval, clearInterval };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'meeting-captions.js'), 'utf8'), vmContext);
    const readers = vmContext.__KeyleafMeetingReaders;
    const el = createFakeElement;
    const zoom = new URL('https://app.zoom.us/wc/join/123456789');
    assert.equal(readers.identifyPlatform(zoom), 'zoom');
    assert.equal(readers.identifyPlatform(new URL('https://zoom.us/account')), null);
    assert.equal(readers.identifyPlatform(new URL('https://zoom.us.example.test/wc/join/123456789')), null);
    assert.equal(readers.identifyPlatform(new URL('https://teams.live.com/v2')), 'teams');
    const spoken = el('span', { class: 'lt-full-transcript__message' }, [], 'Zoom caption');
    const region = el('section', { class: 'lt-full-transcript__list' }, [el('div', {}, [
      el('span', { class: 'lt-full-transcript__display-name' }, [], 'Minh'), spoken,
    ])]);
    const zoomDoc = el('main', {}, [el('button', { class: 'footer__leave-btn' }), region]);
    zoomDoc.documentElement = zoomDoc;
    const messages = [];
    let rescan;
    const stop = readers.observeMeeting(zoomDoc, zoom, (message) => messages.push(message), class {
      constructor(callback) { rescan = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      assert.equal(messages[0].provider, 'zoom');
      assert.equal(messages[0].inCall, true);
      assert.equal(messages[1].line.speaker, 'Minh');
      spoken._text = 'Zoom caption revised';
      rescan();
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(messages[2].line.lineId, messages[1].line.lineId);
      assert.equal(messages[2].line.text, 'Zoom caption revised');
    } finally { stop(); }

    const teamRow = el('div', {}, [el('span', { 'data-tid': 'author' }, [], 'An'),
      el('div', { 'data-tid': 'closed-caption-message' }, [el('span', { 'data-tid': 'closed-caption-text' }, [], 'Teams caption')])]);
    const teamsRegion = el('div', { 'data-tid': 'closed-caption-v2-window-wrapper' }, [teamRow]);
    const teams = new URL('https://teams.cloud.microsoft/v2');
    const inactive = el('main', {}, [teamsRegion]);
    assert.equal(readers.readMeeting(inactive, teams, 'teams').lines.length, 0);
    const active = el('main', {}, [el('button', { id: 'hangup-button' }), teamsRegion]);
    const result = readers.readMeeting(active, teams, 'teams');
    assert.equal(result.lines.length, 1);
    assert.equal(result.lines[0].speaker, 'An');
    assert.equal(result.lines[0].text, 'Teams caption');

    const grouped = el('main', {}, [el('button', { id: 'hangup-button' }), el('section', { 'data-tid': 'closed-captions-renderer' }, [
      el('article', {}, [el('span', { 'data-tid': 'author' }, [], 'An'),
        el('span', { 'data-tid': 'closed-caption-text' }, [], 'First sentence'),
        el('span', { 'data-tid': 'closed-caption-text' }, [], 'Second sentence')]),
    ])]);
    assert.deepEqual(Array.from(readers.readMeeting(grouped, teams, 'teams').lines, (line) => line.speaker), ['An', 'An']);

    const overlayText = el('span', { class: 'subtitle-text' }, [], 'We need chemistry.');
    const overlay = el('div', { id: 'live-transcription-subtitle' }, [overlayText]);
    const zoomOverlay = el('main', {}, [el('button', { class: 'footer__leave-btn' }),
      el('section', { class: 'lt-full-transcript__list' }, [el('p', {}, [], 'Waiting')]), overlay]);
    zoomOverlay.documentElement = zoomOverlay;
    const overlayLines = [];
    let scanOverlay;
    const stopOverlay = readers.observeMeeting(zoomOverlay, zoom, (event) => {
      if (event.line) overlayLines.push(event.line);
    }, class {
      constructor(callback) { scanOverlay = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      assert.equal(overlayLines[0].text, 'We need chemistry.');
      overlayText._text = 'We need physics.';
      scanOverlay();
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.notEqual(overlayLines[1].lineId, overlayLines[0].lineId);
      overlayText._text = 'We need physical examples.';
      scanOverlay();
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(overlayLines.length, 3);
    } finally { stopOverlay(); }
  });

  await runTest('Side panel defaults to localhost, validates workspace addresses and probes local health safely', async () => {
    const spCode = fs.readFileSync(path.join(__dirname, 'sidepanel.js'), 'utf8');
    const sandbox = {
      globalThis: {},
      console,
      Date,
      URL,
      AbortController,
      setTimeout,
      clearTimeout,
      Promise,
      Array,
      Object,
      Boolean,
      String,
    };
    sandbox.globalThis = sandbox;
    sandbox.__KeyleafDisableAutoMount = true;
    vm.runInNewContext(spCode, sandbox);

    const sp = sandbox.__KeyleafSidePanelInternals;
    assert.equal(sp.DEFAULT_WORKSPACE_ADDRESS, 'http://127.0.0.1:5173');
    const local = sp.readWorkspaceTarget(sp.DEFAULT_WORKSPACE_ADDRESS);
    assert.equal(local.url, 'http://127.0.0.1:5173/?live=1&meet=1');
    assert.equal(local.probeLocally, true);
    const hosted = sp.readWorkspaceTarget('https://keyleaf.example/notes?lang=vi#navigation');
    assert.equal(hosted.url, 'https://keyleaf.example/notes?lang=vi&live=1&meet=1');
    assert.equal(hosted.origin, 'https://keyleaf.example');
    assert.equal(hosted.probeLocally, false);
    assert.equal(sp.isTrustedWorkspace(local, null), true);
    assert.equal(sp.isTrustedWorkspace(hosted, null), false);
    assert.equal(sp.isTrustedWorkspace(hosted, hosted.origin), true);
    assert.equal(sp.isTrustedWorkspace(hosted, 'https://keyleaf.example:444'), false);
    const customLocal = sp.readWorkspaceTarget('http://127.0.0.1:5174');
    assert.equal(sp.isTrustedWorkspace(customLocal, null), false);
    assert.equal(customLocal.probeLocally, false);
    assert.deepEqual(JSON.parse(JSON.stringify(sp.workspaceCallStatus({
      inCall: true, provider: 'teams', tabId: 9, windowId: 5,
    }))), { inCall: true, provider: 'teams' });
    for (const unsafe of ['file:///tmp/a', 'http://keyleaf.example/', 'https://user:secret@keyleaf.example/', 'https://github.com/Chouwzi/Keyleaf.git']) {
      assert.equal(sp.readWorkspaceTarget(unsafe), null);
    }
    assert.equal(sp.THEME_STORAGE_KEY, 'keyleaf_sidepanel_theme_v1');
    assert.equal(sp.LEGACY_THEME_STORAGE_KEY, 'voicenote_sidepanel_theme_v1');
    assert.ok(spCode.includes("source: 'keyleaf-meet-extension'"));
    assert.equal(spCode.includes('voicenote-meet-extension'), false);

    const legacyTheme = await sp.readThemeWithLegacyFallback({
      get: async (k) => ({ [k]: k === 'voicenote_sidepanel_theme_v1' ? 'dark' : undefined }),
    });
    assert.equal(legacyTheme, 'dark');

    const primaryTheme = await sp.readThemeWithLegacyFallback({
      get: async (k) => ({
        [k]: k === 'keyleaf_sidepanel_theme_v1' ? 'light' : 'dark',
      }),
    });
    assert.equal(primaryTheme, 'light');

    const okResult = await sp.probeWorkspaceReachable(async (url, options) => {
      assert.equal(url, local.url);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      return { ok: true };
    }, local.url);
    assert.equal(okResult, true);

    const offlineResult = await sp.probeWorkspaceReachable(async () => {
      throw new Error('ECONNREFUSED');
    }, local.url);
    assert.equal(offlineResult, false);
  });

  await runTest('Pinned RSA SPKI manifest key derives deterministic Chrome extension ID matching web-canvas', () => {
    const EXPECTED_EXT_ID = 'cpdncineeejjkjfdemcaedklicmohkcl';
    assert.equal(typeof manifest.key, 'string', 'manifest.json must declare a pinned public SPKI "key"');
    assert.ok(manifest.key.length > 200, 'manifest.key must be a full base64 DER SPKI public key');
    assert.ok(!/PRIVATE KEY/i.test(manifest.key), 'manifest.key must never contain private key material');

    const derBytes = Buffer.from(manifest.key, 'base64');
    assert.equal(derBytes.toString('base64'), manifest.key, 'manifest.key must be canonical base64');

    const pubKey = crypto.createPublicKey({ key: derBytes, format: 'der', type: 'spki' });
    assert.equal(pubKey.type, 'public');
    assert.equal(pubKey.asymmetricKeyType, 'rsa');

    const digest = crypto.createHash('sha256').update(derBytes).digest();
    let derivedId = '';
    for (let i = 0; i < 16; i += 1) {
      const byte = digest[i];
      derivedId += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
      derivedId += String.fromCharCode(97 + (byte & 0x0f));
    }
    assert.equal(derivedId.length, 32);
    assert.match(derivedId, /^[a-p]{32}$/);
    assert.equal(
      derivedId,
      EXPECTED_EXT_ID,
      `Derived Chrome extension ID ${derivedId} does not match pinned ${EXPECTED_EXT_ID}`,
    );

    const hostLinkPath = path.join(REPO_ROOT, 'web-canvas', 'src', 'bridge-client', 'browserLiveHostLink.ts');
    assert.ok(fs.existsSync(hostLinkPath), 'Expected web-canvas browserLiveHostLink.ts to exist');
    const hostLinkSrc = fs.readFileSync(hostLinkPath, 'utf8');
    const idMatch = hostLinkSrc.match(/PINNED_MEET_EXTENSION_ID\s*=\s*['"]([a-p]{32})['"]/);
    assert.ok(idMatch, 'Expected PINNED_MEET_EXTENSION_ID constant in browserLiveHostLink.ts');
    assert.equal(
      idMatch[1],
      derivedId,
      `web-canvas PINNED_MEET_EXTENSION_ID (${idMatch[1]}) drifted from manifest.json key ID (${derivedId})`,
    );
  });

  console.log(`\nAll ${passed} extension verification checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
