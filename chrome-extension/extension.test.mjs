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
  const backgroundSandbox = { URL };
  for (const file of ['workspace-config.js', 'background.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), backgroundSandbox);
  }

  await runTest('Manifest V3 schema, permissions, host permissions, and referenced assets', () => {
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.minimum_chrome_version, '140');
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
      'https://meet.google.com/*', 'https://*.zoom.us/*', 'https://teams.microsoft.com/*', 'https://teams.live.com/*',
      'https://teams.cloud.microsoft/*', 'https://www.youtube.com/*', 'https://m.youtube.com/*',
      'http://127.0.0.1:5173/*', 'http://localhost:5173/*',
    ]);

    assert.equal(manifest.background?.service_worker, 'background.js');
    assert.ok(fs.existsSync(path.join(__dirname, manifest.background.service_worker)));

    assert.equal(manifest.side_panel?.default_path, 'sidepanel.html');
    assert.ok(fs.existsSync(path.join(__dirname, manifest.side_panel.default_path)));

    assert.equal(manifest.content_scripts, undefined, 'Meeting content scripts must wait for protected storage');
    const scripts = JSON.parse(JSON.stringify(backgroundSandbox.__KeyleafMeetingScripts));
    assert.equal(scripts.length, 3, 'Expected exactly 3 ISOLATED-world content scripts');
    assert.ok(scripts.every((script) => script.world === undefined), 'Zero world: MAIN scripts permitted');
    const [meetCs, otherMeetings, youtubeCs] = scripts;
    assert.ok(meetCs.matches.includes('https://meet.google.com/*'));
    assert.deepEqual(meetCs.js, ['stage-capture.js', 'meet-content.js']);
    assert.ok(meetCs.css.includes('meet-content.css'));
    assert.deepEqual(otherMeetings.js, ['stage-capture.js', 'meeting-captions.js']);
    assert.deepEqual(otherMeetings?.matches, [
      'https://*.zoom.us/wc/*', 'https://teams.microsoft.com/*', 'https://teams.live.com/*', 'https://teams.cloud.microsoft/*',
    ]);
    assert.deepEqual(youtubeCs.js, ['stage-capture.js', 'youtube-content.js']);
    assert.deepEqual(youtubeCs.matches, ['https://www.youtube.com/*', 'https://m.youtube.com/*']);
    assert.ok(![...manifest.host_permissions, ...scripts.flatMap(({ matches }) => matches)]
      .some((pattern) => pattern === '<all_urls>' || /^https?:\/\/\*\//.test(pattern)));
    for (const content of scripts) {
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

  await runTest('Meeting scripts wait for both storage restrictions and resume open meeting tabs', async () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const activity = [];
    const registrations = [];
    let finishLocal;
    let finishSync;
    let onStartup;
    const local = { setAccessLevel: () => new Promise((resolve) => { finishLocal = resolve; }) };
    const sync = { setAccessLevel: () => new Promise((resolve) => { finishSync = resolve; }) };
    const chrome = {
      storage: { local, sync },
      runtime: { onStartup: { addListener: (listener) => { onStartup = listener; } } },
      scripting: {
        getRegisteredContentScripts: async () => registrations.slice(),
        registerContentScripts: async (scripts) => {
          activity.push('register');
          registrations.push(...scripts);
        },
        insertCSS: async ({ files }) => activity.push(...files),
        executeScript: async ({ files }) => activity.push(...files),
      },
      tabs: { query: async () => [{ id: 17 }] },
    };
    backgroundSandbox.__KeyleafCreateBackgroundController(chrome).install();
    assert.equal(typeof finishLocal, 'function');
    assert.equal(typeof finishSync, 'function');
    finishLocal();
    await flush();
    assert.deepEqual(activity, []);
    finishSync();
    await flush();
    assert.deepEqual(activity, [
      'register',
      'meet-content.css', 'stage-capture.js', 'meet-content.js',
      'stage-capture.js', 'meeting-captions.js',
      'stage-capture.js', 'youtube-content.js',
    ]);
    assert.equal(registrations.length, 3);
    assert.ok(registrations.every((script) => script.persistAcrossSessions === false && script.runAt === 'document_idle' && script.world === undefined));
    onStartup();
    await flush();
    assert.equal(activity.length, 8);

    registrations.length = 0;
    activity.length = 0;
    sync.setAccessLevel = async () => { throw new Error('Unavailable'); };
    backgroundSandbox.__KeyleafCreateBackgroundController(chrome).install();
    finishLocal();
    await flush();
    assert.deepEqual(activity, []);
  });

  await runTest('JavaScript syntax passes `node --check` across all scripts', () => {
    const scripts = [
      'background.js',
      'stage-capture.js',
      'meet-content.js',
      'meeting-captions.js',
      'youtube-content.js',
      'workspace-config.js',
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
      'stage-capture.js',
      'meet-content.js',
      'meeting-captions.js',
      'youtube-content.js',
      'meet-content.css',
      'sidepanel.html',
      'sidepanel.css',
      'workspace-config.js',
      'sidepanel.js',
      'AGENTS.md',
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
    const stageCaptureJsStrings = extractJsUiStrings(
      fs.readFileSync(path.join(__dirname, 'stage-capture.js'), 'utf8'),
    );
    const youtubeJsStrings = extractJsUiStrings(
      fs.readFileSync(path.join(__dirname, 'youtube-content.js'), 'utf8'),
    );

    const allUiStrings = [
      ...manifestStrings.map((text) => ({ source: 'manifest.json', text })),
      ...htmlStrings.map((text) => ({ source: 'sidepanel.html', text })),
      ...meetJsStrings.map((text) => ({ source: 'meet-content.js', text })),
      ...sidepanelJsStrings.map((text) => ({ source: 'sidepanel.js', text })),
      ...stageCaptureJsStrings.map((text) => ({ source: 'stage-capture.js', text })),
      ...youtubeJsStrings.map((text) => ({ source: 'youtube-content.js', text })),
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
    assert.match(sidepanelHtml, /sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups"/);
    assert.doesNotMatch(sidepanelHtml, /allow-top-navigation/);
    assert.match(sidepanelJs, /if \(canConnect\) frameEl\?\.setAttribute\('allow', 'microphone; display-capture; clipboard-write'\)/);
    assert.match(sidepanelCss, /button:disabled/);
  });

  await runTest('Service worker isolates meetings, captions and stored data per browser window', async () => {
    const sandbox = { URL };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'workspace-config.js'), 'utf8'), sandbox);
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), sandbox);
    const createController = sandbox.__KeyleafCreateBackgroundController;
    const clone = (value) => JSON.parse(JSON.stringify(value));
    const positionKey = 'keyleaf_meet_pill_pos_v1';
    const sessionKey = 'keyleaf_meet_state_v1';
    const extensionUrl = 'chrome-extension://keyleaf/';
    const panel = { url: extensionUrl + 'sidepanel.html', frameId: 0 };
    const meeting = (id, windowId, url = 'https://meet.google.com/abc-defg-hij', active = true) =>
      ({ url, frameId: 0, tab: { id, windowId, active } });
    const first = meeting(77, 5);
    const second = meeting(88, 6, 'https://teams.live.com/v2');
    const broadcasts = [];
    const opened = [];
    const requests = [];
    const refreshes = [];
    const tabListeners = {};
    let closeWindow;
    let connect;
    let storageChanged;
    let rejectSyncWrite = false;
    const prefsKey = 'keyleaf_meeting_workspace_v1';
    const trustKey = 'keyleaf_trusted_workspace_address_v2';
    const events = (addListener = () => {}) => ({ addListener });
    const area = (memory) => ({
      get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, memory[key]])),
      set: async (data) => Object.assign(memory, clone(data)),
      remove: async (keys) => [keys].flat().forEach((key) => delete memory[key]),
      setAccessLevel: async (options) => requests.push(options.accessLevel),
    });
    const local = { voicenote_meet_pill_pos_v1: { top: 24, right: 42 } };
    const memory = {};
    const syncArea = area({});
    const fakeChrome = {
      storage: {
        local: area(local), session: area(memory),
        sync: { ...syncArea, set: async (data) => {
          if (rejectSyncWrite) throw new Error('Sync write rejected');
          return syncArea.set(data);
        } },
        onChanged: events((listener) => { storageChanged = listener; }),
      },
      sidePanel: {
        setPanelBehavior: async ({ openPanelOnActionClick }) => assert.equal(openPanelOnActionClick, true),
        open: async ({ tabId }) => opened.push(tabId),
      },
      runtime: {
        getURL: (name) => extensionUrl + name,
        onInstalled: events(),
        onStartup: events(),
        onMessage: events(),
        onConnect: events((listener) => { connect = listener; }),
      },
      tabs: {
        onRemoved: events((listener) => { tabListeners.removed = listener; }),
        onDetached: events((listener) => { tabListeners.detached = listener; }),
        onAttached: events((listener) => { tabListeners.attached = listener; }),
        onActivated: events((listener) => { tabListeners.activated = listener; }),
        onUpdated: events((listener) => { tabListeners.updated = listener; }),
        sendMessage: async (...args) => refreshes.push(args),
      },
      windows: { onRemoved: events((listener) => { closeWindow = listener; }) },
    };

    const controller = createController(fakeChrome);
    controller.install();
    assert.deepEqual(requests, ['TRUSTED_CONTEXTS', 'TRUSTED_CONTEXTS'], 'Both restrictions start before install returns');
    const call = (message, sender, instance = controller) => new Promise((resolve) => {
      if (!instance.handleRuntimeMessage(message, sender, resolve)) resolve(null);
    });
    const snapshot = (windowId, instance) => call({ type: 'GET_MEET_STATE', windowId }, panel, instance);
    assert.equal((await call({ type: 'GET_WORKSPACE_SETTINGS' }, panel)).ok, true);
    assert.deepEqual(requests, ['TRUSTED_CONTEXTS', 'TRUSTED_CONTEXTS']);
    const subscribe = (sender, windowId) => {
      let listener;
      connect({
        name: 'keyleaf-meeting-panel', sender,
        onMessage: events((receive) => { listener = receive; }), onDisconnect: events(),
        postMessage: (data) => broadcasts.push(clone(data)),
      });
      listener?.({ windowId });
      return Boolean(listener);
    };
    assert.equal(subscribe(first, 5), false);
    assert.equal(subscribe(panel, 5), true);
    assert.equal(subscribe(panel, 6), true);
    const old = 'https://example.test/notes?lang=vi';
    const next = 'https://example.test/different';
    await call({ type: 'SAVE_WORKSPACE_SETTINGS', value: { url: old } }, panel);
    assert.equal((await call({ type: 'APPROVE_WORKSPACE', address: old }, panel)).ok, true);
    rejectSyncWrite = true;
    assert.equal((await call({ type: 'SAVE_WORKSPACE_SETTINGS', value: { url: next } }, panel)).ok, false);
    assert.equal((await call({ type: 'GET_WORKSPACE_SETTINGS' }, panel)).approvedAddress, old);
    rejectSyncWrite = false;
    storageChanged({ [prefsKey]: { oldValue: { url: old }, newValue: { url: next } } }, 'sync');
    storageChanged({ [prefsKey]: { oldValue: { url: next }, newValue: { url: old } } }, 'sync');
    await call({ type: 'GET_WORKSPACE_SETTINGS' }, panel);
    assert.equal(local[trustKey], undefined);
    const unsupported = createController({ ...fakeChrome, storage: { ...fakeChrome.storage, sync: {
      ...syncArea, setAccessLevel: async () => { throw new Error('Unavailable'); },
    } } });
    assert.equal((await call({ type: 'GET_WORKSPACE_SETTINGS' }, panel, unsupported)).ok, false);

    const status = { type: 'MEET_CALL_STATUS', inCall: true };
    const caption = (lineId, text) => ({ type: 'MEET_CAPTION_LINE', line: { lineId, speaker: 'An', text } });
    const opening = call({ type: 'OPEN_SIDE_PANEL', inCall: true, callCode: 'abc-defg-hij' }, first);
    assert.deepEqual(opened, [77]);
    assert.equal((await opening).ok, true);
    assert.equal((await call(caption('meet-1', 'First meeting'), first)).stored, true);
    assert.equal((await call(caption('meet-1', 'First meeting updated'), first)).stored, true);
    assert.equal((await call(caption('meet-1', 'First meeting updated'), first)).stored, false);
    const dirtyLine = caption('teams-1', '  Second   meeting ');
    await call({ ...status, provider: 'meet' }, second);
    assert.equal((await call(dirtyLine, second)).stored, true);
    assert.equal((await snapshot(6)).callStatus.provider, 'teams');
    assert.equal((await snapshot(6)).captions[0].text, 'Second meeting');
    assert.equal((await snapshot(5)).captions[0].text, 'First meeting updated');
    assert.equal((await call(caption('meet-2', 'Another window remains active'), first)).stored, true);
    assert.deepEqual(broadcasts.filter((event) => event.type === 'MEET_CAPTIONS_CLEARED').map((event) => event.callStatus.windowId), [5, 6]);

    const inactive = meeting(91, 5, 'https://meet.google.com/def-ghij-klm', false);
    await call(status, inactive);
    assert.equal((await call(caption('background', 'Inactive tab'), inactive)).stored, false);
    assert.equal((await call({ ...status, windowId: 5 }, { ...inactive, frameId: 2 })), null);
    assert.equal((await call(status, meeting(90, 5, 'https://teams.live.com.example/v2'))), null);
    assert.equal(await call(status, meeting(90, 5, 'https://example.zoom.us/wc/profile')), null);
    assert.equal(await call({ type: 'GET_MEET_STATE', windowId: 5 }, { ...panel, tab: { windowId: 6 } }), null);
    assert.equal((await call({ type: 'GET_MEET_STATE', windowId: 5 }, second)), null);
    assert.equal((await call({ type: 'CLEAR_MEET_CAPTIONS', windowId: 5 }, second)), null);
    assert.equal((await snapshot(5)).captions.length, 2);

    const resumed = createController(fakeChrome);
    assert.equal((await snapshot(5, resumed)).captions.length, 2);
    assert.equal((await snapshot(6, resumed)).captions.length, 1);
    assert.equal(memory[sessionKey].windows.length, 2);
    await call({ type: 'CLEAR_MEET_CAPTIONS', windowId: 6 }, panel);
    assert.equal((await snapshot(6)).captions.length, 0);
    assert.equal((await snapshot(6)).captionGeneration, (await snapshot(6, resumed)).captionGeneration + 1);
    assert.equal((await snapshot(6, createController(fakeChrome))).captionGeneration, (await snapshot(6)).captionGeneration);
    assert.equal((await snapshot(5)).captions.length, 2);
    tabListeners.updated(77, { status: 'complete' }, first.tab);
    assert.equal((await snapshot(5)).callStatus.inCall, true);
    tabListeners.updated(77, { status: 'loading' }, first.tab);
    assert.equal((await snapshot(5)).callStatus.inCall, false);
    assert.equal((await snapshot(6)).callStatus.inCall, true);
    tabListeners.detached(88, { oldWindowId: 6 });
    assert.equal((await snapshot(6)).callStatus.inCall, false);
    tabListeners.attached(88, { newWindowId: 5 });
    tabListeners.activated({ tabId: 88, windowId: 5 });
    assert.deepEqual(clone(refreshes), Array.from({ length: 2 }, () => [
      88, { type: 'REFRESH_MEET_CALL_STATUS' }, { frameId: 0 },
    ]));
    const moved = meeting(88, 5, second.url);
    await call(status, moved);
    assert.equal((await call(caption('after-move', 'Caption after tab move'), moved)).stored, true);
    assert.equal((await snapshot(5)).captions[0].text, 'Caption after tab move');
    assert.equal((await snapshot(6)).captions.length, 0);
    await call(status, second);
    tabListeners.removed(88, { windowId: 6 });
    assert.equal((await snapshot(6)).callStatus.inCall, false);
    closeWindow(6);
    assert.equal((await snapshot(6)).callStatus.tabId, null);
    assert.equal(memory[sessionKey].windows.length, 1);
    const zoom = meeting(90, 5, 'https://example.zoom.us/wc/join/123456789');
    await call(status, zoom);
    assert.equal((await snapshot(5)).callStatus.provider, 'zoom');
    await call({ ...status, inCall: false, provider: null }, { ...zoom, url: 'https://example.zoom.us/wc/' });
    assert.equal((await snapshot(5)).callStatus.inCall, false);
    assert.equal((await snapshot(5)).callStatus.provider, 'zoom');

    const position = await call({ type: 'GET_MEET_PILL_POSITION' }, first);
    assert.deepEqual(clone(position.position), { top: 24, right: 42 });
    assert.deepEqual(local[positionKey], position.position);
    assert.equal(await call({ type: 'GET_MEET_PILL_POSITION' }, second), null);
    await call({ type: 'SET_MEET_PILL_POSITION', position: { top: 100, right: 9 } }, first);
    await call({ type: 'SET_MEET_PILL_POSITION', position: { top: Infinity, right: 9 } }, first);
    assert.deepEqual(local[positionKey], { top: 100, right: 9 });

    const legacyMemory = { voicenote_meet_state_v1: {
      callStatus: { windowId: 3, callCode: 'leg-acyy-123' },
      captions: [{ lineId: 'legacy-1', speaker: 'Dr. Legacy', text: 'Migrated caption', timestampMs: 500 }],
    } };
    const legacy = createController({ ...fakeChrome, storage: { session: area(legacyMemory) } });
    assert.equal((await snapshot(3, legacy)).captions[0].text, 'Migrated caption');
    assert.equal((await snapshot(5, legacy)).captions.length, 0);
    assert.equal(legacyMemory[sessionKey].windows.length, 1);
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
    for (const label of ['Leave call', 'Rời khỏi cuộc gọi', '通話から退出']) {
      for (const attribute of ['aria-label', 'data-tooltip']) {
        const button = createFakeElement('button', { [attribute]: label });
        const fixture = { querySelectorAll: (selector) => selector.includes(`button[${attribute}*="${label}" i]`) ? [button] : [] };
        assert.equal(internals.hasJoinedCall(fixture, false), true, label);
      }
    }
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
    const { stop, refresh } = readers.observeMeeting(zoomDoc, zoom, (message) => messages.push(message), class {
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
      refresh();
      assert.equal(messages[3].type, 'MEET_CALL_STATUS');
      assert.equal(messages[3].inCall, true);
      assert.equal(messages.length, 4, 'A tab refresh does not repeat the displayed caption');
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
    const direct = el('main', {}, [el('button', { id: 'hangup-button' }),
      el('section', { 'data-tid': 'closed-captions-renderer' }, [
        el('div', { 'data-tid': 'closed-caption-text' }, [
          el('span', { 'data-tid': 'closed-caption-author' }, [], 'An'), el('span', {}, [], 'Actual caption'),
        ]),
      ])]);
    assert.equal(readers.readMeeting(direct, teams, 'teams').lines[0].speaker, 'An');
    assert.equal(readers.readMeeting(direct, teams, 'teams').lines[0].text, 'Actual caption');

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
    const { stop: stopOverlay } = readers.observeMeeting(zoomOverlay, zoom, (event) => {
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
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'workspace-config.js'), 'utf8'), sandbox);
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
    assert.equal(sp.isTrustedWorkspace(hosted, hosted.address), true);
    assert.equal(sp.isTrustedWorkspace(hosted, hosted.origin), false);
    assert.equal(sp.isTrustedWorkspace(sp.readWorkspaceTarget('https://keyleaf.example/other?lang=vi'), hosted.address), false);
    assert.equal(sp.isTrustedWorkspace(sp.readWorkspaceTarget('https://keyleaf.example/notes?lang=en'), hosted.address), false);
    assert.equal(sp.isTrustedWorkspace(sp.readWorkspaceTarget('http://127.0.0.1:5173/other'), null), false);
    const customLocal = sp.readWorkspaceTarget('http://127.0.0.1:5174');
    assert.equal(sp.isTrustedWorkspace(customLocal, null), false);
    assert.equal(customLocal.probeLocally, false);
    assert.equal(sp.readWorkspaceTarget('https://keyleaf.example/?q=' + 'a'.repeat(2048)), null);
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

  await runTest('Mounted side panel accepts only worker relay and protects the displayed workspace address', async () => {
    const extensionUrl = 'chrome-extension://keyleaf/';
    const windowId = 5;
    const prefsKey = 'keyleaf_meeting_workspace_v1';
    const trustKey = 'keyleaf_trusted_workspace_address_v2';
    const posts = [];
    const elements = new Map();
    const memory = { local: {}, sync: {} };
    let receive;
    let disconnect;
    let windowMessage;
    const challenges = [];
    let changed;
    const timers = [];
    const retryTimers = new Map();
    const status = { windowId, provider: 'meet', inCall: true };
    const line = (id, text) => ({ type: 'MEET_CAPTION_LINE', callStatus: status, line: { lineId: id, speaker: 'An', text } });

    function element() {
      const listeners = new Map();
      const attributes = new Map();
      const children = [];
      const node = {
        children, dataset: {}, hidden: false, disabled: false, value: '',
        setAttribute: (key, value) => attributes.set(key, value),
        removeAttribute: (key) => attributes.delete(key),
        getAttribute: (key) => attributes.get(key),
        addEventListener: (event, listener) => listeners.set(event, listener),
        trigger: (event, args) => listeners.get(event)?.(args),
        append: (...items) => {
          for (const item of items) {
            item.remove = () => {
              const index = children.indexOf(item);
              if (index !== -1) children.splice(index, 1);
            };
            children.push(item);
          }
        },
        appendChild: (child) => node.append(child),
        querySelector: (selector) => {
          const role = selector.match(/data-role="(.*?)"/)?.[1];
          return children.flatMap((child) => [child, ...child.children]).find((child) => child.dataset.role === role);
        },
      };
      return node;
    }
    function node(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    }
    const frame = node('vn-workspace-frame');
    frame.contentWindow = { postMessage: (message, origin, [port]) => challenges.push({ message, origin, port }) };
    class Channel {
      constructor() {
        this.port1 = { postMessage: (message) => posts.push(message), close() {} };
        this.port2 = { reply: (data) => this.port1.onmessage({ data }), close() {} };
      }
    }
    const chromeArea = (area) => ({
      get: async (key) => ({ [key]: memory[area][key] }),
      set: async (updates) => {
        Object.assign(memory[area], updates);
        changed?.(Object.fromEntries(Object.entries(updates).map(([key, newValue]) => [key, { newValue }])), area);
        await new Promise((resolve) => setImmediate(resolve));
      },
    });
    const sandbox = {
      URL, AbortController, Date, MessageChannel: Channel, fetch: async () => ({ ok: true }),
      setTimeout: (callback, delay) => {
        if (delay === 250) timers.push(callback);
        const id = Symbol();
        retryTimers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: (id) => retryTimers.delete(id), setInterval() {},
      document: { documentElement: element(), getElementById: node, createElement: element },
      window: { matchMedia: () => ({ matches: false }) },
      chrome: {
        windows: { getCurrent: async () => ({ id: windowId }) },
        storage: { local: chromeArea('local'), sync: chromeArea('sync'), onChanged: { addListener: (listener) => { changed = listener; } } },
        runtime: {
          id: 'keyleaf',
          getURL: (file) => extensionUrl + file,
          onMessage: { addListener: (listener) => { windowMessage = listener; } },
          connect: ({ name }) => {
            assert.equal(name, 'keyleaf-meeting-panel');
            return {
              onMessage: { addListener: (listener) => { receive = listener; } },
              onDisconnect: { addListener: (listener) => { disconnect = listener; } },
              postMessage: (message) => assert.equal(message.windowId, windowId),
            };
          },
          sendMessage: async (message) => {
            const preferences = sandbox.__KeyleafWorkspaceConfig.readWorkspacePreferences(memory.sync[prefsKey]);
            if (message.type === 'APPROVE_WORKSPACE') await sandbox.chrome.storage.local.set({ [trustKey]: message.address });
            return { ok: true, preferences, approvedAddress: memory.local[trustKey] };
          },
        },
      },
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'workspace-config.js'), 'utf8'), sandbox);
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'sidepanel.js'), 'utf8'), sandbox);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const tick = (delay) => {
      const next = Array.from(retryTimers).find(([, timer]) => timer.delay === delay);
      assert.ok(next, 'Expected a timer with delay ' + delay);
      retryTimers.delete(next[0]);
      next[1].callback();
    };
    await settle();
    assert.equal(frame.getAttribute('src'), 'http://127.0.0.1:5173/?live=1&meet=1');
    assert.equal(windowMessage, undefined, 'Content-script broadcasts must have no listener');
    receive({ ...line('wrong', 'Wrong window'), callStatus: { windowId: 6 } });
    receive({ type: 'MEET_CAPTION_LINE', line: { lineId: 'missing', text: 'No window' } });
    const history = line('old', 'History').line;
    receive({ type: 'MEET_STATE', callStatus: status, captionGeneration: 1, captions: [history] });
    receive(line('live', 'New live line'));
    assert.equal(node('vn-captions-list').children.length, 2);
    frame.trigger('load');
    assert.equal(posts.length, 0);
    const first = challenges[0];
    assert.equal(first.origin, 'http://127.0.0.1:5173');
    assert.deepEqual(Object.keys(first.message), ['type']);
    assert.equal(first.message.type, 'KEYLEAF_WORKSPACE_CONNECT');
    const local = frame.getAttribute('src');
    first.port.reply({ type: 'WORKSPACE_READY', url: local + '&different=true' });
    assert.equal(posts.length, 0);
    disconnect();
    tick(1000);
    receive({ type: 'MEET_STATE', callStatus: status, captionGeneration: 1, captions: [history] });
    for (let i = 0; i < 8; i += 1) tick(1500);
    assert.equal(node('vn-workspace-connection').hidden, false);
    assert.equal(challenges.length, 9);
    tick(10000);
    first.port.reply({ type: 'WORKSPACE_READY', url: local });
    assert.equal(posts.length, 0, 'A response from an expired connection cannot release the queue');
    challenges.at(-1).port.reply({ type: 'WORKSPACE_READY', url: local });
    assert.equal(node('vn-workspace-connection').hidden, true);
    assert.deepEqual(posts.map((entry) => entry.type), ['MEET_CALL_STATUS', 'MEET_CAPTION_LINE']);
    assert.equal(posts[1].line.text, 'New live line');

    const approval = node('vn-approve-workspace');
    const sync = sandbox.chrome.storage.sync;
    const remote = 'https://example.com/notes?space=a';
    const previousTimers = timers.length;
    await sync.set({ [prefsKey]: { url: remote, captionsOnly: true } });
    assert.equal(node('vn-workspace-approval').hidden, true);
    assert.equal(approval.dataset.address, undefined);
    assert.equal(timers.length, previousTimers);
    await sync.set({ [prefsKey]: { url: remote, captionsOnly: false } });
    assert.equal(timers.length, previousTimers + 1);
    assert.equal(approval.disabled, true);
    assert.equal(node('vn-approval-address').textContent, remote);
    assert.equal(node('vn-approval-origin').textContent, new URL(remote).origin);
    assert.equal(frame.getAttribute('src'), undefined);
    assert.equal(frame.getAttribute('allow'), undefined);
    approval.trigger('click', { isTrusted: true });
    assert.equal(memory.local[trustKey], undefined);
    receive(line('private', 'Do not relay this'));
    assert.equal(posts.length, 2);
    timers.at(-1)();
    approval.trigger('click', { isTrusted: false });
    assert.equal(memory.local[trustKey], undefined);
    approval.trigger('click', { isTrusted: true });
    await settle();
    assert.equal(memory.local[trustKey], remote);
    assert.equal(frame.getAttribute('src'), remote + '&live=1&meet=1');
    frame.trigger('load');
    const second = challenges.at(-1);
    receive(line('before-clear', 'Discard when a newer clear is found'));
    disconnect();
    tick(1000);
    receive({ type: 'MEET_STATE', callStatus: status, captionGeneration: 2, captions: [] });
    second.port.reply({ type: 'WORKSPACE_READY', url: frame.getAttribute('src') });
    assert.equal(posts.some((entry) => entry.line?.lineId === 'private'), false);
    assert.equal(posts.some((entry) => entry.line?.lineId === 'before-clear'), false);
    receive(line('after-clear', 'Only current generation is visible'));
    receive({ type: 'MEET_CAPTIONS_CLEARED', callStatus: { windowId: 6 } });
    assert.equal(node('vn-captions-list').children.length, 1);
    receive({ type: 'MEET_CAPTIONS_CLEARED', callStatus: { windowId } });
    assert.equal(node('vn-captions-list').children.length, 0);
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

  await runTest('stage-capture.js scores Meet/Teams/Zoom stages, rejects webcams, enforces blank/DRM fallback, rate caps, captureEpoch, and zero-work idle', async () => {
    const stageSrc = fs.readFileSync(path.join(__dirname, 'stage-capture.js'), 'utf8');
    assert.equal(/\bnew\s+Worker\b/.test(stageSrc), false, 'stage-capture.js must never spawn Workers');
    const sandbox = {
      Uint8Array, Uint8ClampedArray, Float32Array, WeakMap, Set, Map, Array, Object, Math, Number, String, Boolean, JSON, Date, Promise,
      btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
      Buffer,
      setTimeout, clearTimeout, setInterval, clearInterval,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(stageSrc, sandbox);
    const sc = sandbox.__KeyleafStageCapture;
    assert.ok(sc, 'Expected __KeyleafStageCapture export');

    // 1. scoreStageCandidate tests
    const viewportArea = 1280 * 720;
    const meet30fpsShare = sc.scoreStageCandidate({
      tagName: 'VIDEO',
      rectWidth: 640,
      rectHeight: 320,
      visibleFraction: 1,
      objectFit: 'contain',
      sourceWidth: 1280,
      sourceHeight: 720,
      readyState: 4,
    }, { provider: 'meet', viewportArea, count: 4, medianArea: 80_000 });
    assert.ok(meet30fpsShare >= 50, `Meet 30fps screenshare with sidebar must score >= 50, got ${meet30fpsShare}`);

    const portraitPdf = sc.scoreStageCandidate({
      tagName: 'VIDEO',
      rectWidth: 500,
      rectHeight: 680,
      visibleFraction: 1,
      objectFit: 'contain',
      sourceWidth: 800,
      sourceHeight: 1100,
      readyState: 4,
    }, { provider: 'meet', viewportArea, count: 1, medianArea: 340_000 });
    assert.ok(portraitPdf >= 50, `Portrait PDF with contain must score >= 50, got ${portraitPdf}`);

    const zoomCanvasShare = sc.scoreStageCandidate({
      tagName: 'CANVAS',
      rectWidth: 960,
      rectHeight: 540,
      visibleFraction: 1,
      sourceWidth: 1280,
      sourceHeight: 720,
    }, { provider: 'zoom', viewportArea, count: 1, medianArea: 518_400 });
    assert.ok(zoomCanvasShare >= 50, `Zoom share canvas must score >= 50, got ${zoomCanvasShare}`);
    assert.equal(sc.scoreStageCandidate({
      tagName: 'CANVAS',
      rectWidth: 960,
      rectHeight: 540,
      visibleFraction: 1,
      sourceWidth: 1280,
      sourceHeight: 720,
    }, { provider: 'meet', viewportArea, count: 1, medianArea: 518_400 }), -Infinity);

    assert.equal(sc.isMirroredTransform('matrix(-1, 0, 0, 1, 0, 0)'), true);
    assert.equal(sc.isMirroredTransform('scaleX(-1)'), true);
    assert.equal(sc.isMirroredTransform('matrix(1, 0, 0, 1, 0, 0)'), false);
    assert.equal(sc.scoreStageCandidate({
      tagName: 'VIDEO', rectWidth: 900, rectHeight: 500, visibleFraction: 1,
      objectFit: 'contain', sourceWidth: 1280, sourceHeight: 720, readyState: 4, mirrored: true,
    }, { provider: 'meet', viewportArea, count: 1 }), -Infinity);
    assert.equal(sc.scoreStageCandidate({
      tagName: 'VIDEO', rectWidth: 900, rectHeight: 500, visibleFraction: 1,
      objectFit: 'contain', sourceWidth: 1280, sourceHeight: 720, readyState: 4, isLocalVideo: true,
    }, { provider: 'meet', viewportArea, count: 1 }), -Infinity);
    assert.equal(sc.scoreStageCandidate({
      tagName: 'VIDEO', rectWidth: 900, rectHeight: 500, visibleFraction: 1,
      objectFit: 'contain', sourceWidth: 1280, sourceHeight: 720, readyState: 4, hasMediaKeys: true,
    }, { provider: 'meet', viewportArea, count: 1 }), -Infinity);

    const webcamGrid = sc.scoreStageCandidate({
      tagName: 'VIDEO', rectWidth: 420, rectHeight: 280, visibleFraction: 1,
      objectFit: 'cover', sourceWidth: 640, sourceHeight: 480, readyState: 4,
    }, { provider: 'meet', viewportArea, count: 4, medianArea: 117_600 });
    assert.ok(webcamGrid < 50, `4-tile webcam grid must be rejected, got ${webcamGrid}`);

    const oneOnOneCoverWebcam = sc.scoreStageCandidate({
      tagName: 'VIDEO', rectWidth: 1000, rectHeight: 600, visibleFraction: 1,
      objectFit: 'cover', sourceWidth: 1280, sourceHeight: 720, readyState: 4,
    }, { provider: 'meet', viewportArea, count: 1, medianArea: 600_000 });
    assert.ok(oneOnOneCoverWebcam < 50, `1-on-1 large cover webcam must be rejected, got ${oneOnOneCoverWebcam}`);

    // 2. Letterboxed stageRectNorm calculation
    const letterboxedVideo = {
      tagName: 'VIDEO',
      videoWidth: 1920,
      videoHeight: 1080,
      style: { objectFit: 'contain' },
      getBoundingClientRect: () => ({ left: 100, top: 0, width: 800, height: 600, right: 900, bottom: 600 }),
    };
    const rectInfo = sc.computeRenderedStageRect(letterboxedVideo, { innerWidth: 1000, innerHeight: 600 }, { hidden: false });
    // 16:9 inside 800x600 -> painted height 450, top = 75, bottom = 525 -> ymin = 125, ymax = 875
    assert.deepEqual(Array.from(rectInfo.stageRectNorm), [125, 100, 875, 900]);
    assert.equal(rectInfo.stageRectReliable, true);

    // 3. Helper to synthesize 160x90 RGBA patterns
    function makePatternRgba(seed, alpha = 255) {
      const data = new Uint8ClampedArray(160 * 90 * 4);
      for (let y = 0; y < 90; y += 1) {
        for (let x = 0; x < 160; x += 1) {
          const idx = (y * 160 + x) * 4;
          const v = ((x * (seed + 3) + y * (seed + 5) * 2) % 200) + 25;
          data[idx] = v;
          data[idx + 1] = (v + seed * 17) % 255;
          data[idx + 2] = (255 - v);
          data[idx + 3] = alpha;
        }
      }
      return data;
    }

    // 3b. Full-frame blank detection catches cleared/solid canvases without falsely flagging sparse white lecture slides
    const allZeroRgba = new Uint8ClampedArray(160 * 90 * 4);
    assert.equal(sc.isSensorBlankOrCleared(allZeroRgba, 160, 90), true);
    const solidWhiteRgba = new Uint8ClampedArray(160 * 90 * 4).fill(255);
    assert.equal(sc.isSensorBlankOrCleared(solidWhiteRgba, 160, 90), true);
    const sparseWhiteSlide = new Uint8ClampedArray(160 * 90 * 4).fill(255);
    // Draw a thin dark header band at y=7..12 (strictly between sparse 8x8 sample rows y=5 and y=16!)
    for (let y = 7; y <= 12; y += 1) {
      for (let x = 12; x < 148; x += 1) {
        const p = (y * 160 + x) * 4;
        sparseWhiteSlide[p] = 29;
        sparseWhiteSlide[p + 1] = 78;
        sparseWhiteSlide[p + 2] = 216;
        sparseWhiteSlide[p + 3] = 255;
      }
    }
    assert.equal(sc.isSensorBlankOrCleared(sparseWhiteSlide, 160, 90), false);

    // 4. 3-read blank WebGL canvas fallback + DRM/SecurityError fallback + no-panel zero-work
    let nowMs = 10_000;
    let connectCount = 0;
    let disconnectCount = 0;
    let drawCount = 0;
    let currentRgba = new Uint8ClampedArray(160 * 90 * 4); // all alpha 0 = WebGL cleared buffer
    let throwSecurityError = false;
    const posted = [];
    const statusUpdates = [];
    const fakeZoomCanvas = {
      tagName: 'CANVAS',
      width: 1280,
      height: 720,
      isConnected: true,
      style: {},
      getAttribute: () => null,
      closest: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540 }),
    };
    const fakeDoc = {
      hidden: false,
      querySelectorAll: (sel) => (sel === 'canvas' ? [fakeZoomCanvas] : []),
    };
    const fakeWin = { innerWidth: 1280, innerHeight: 720, getComputedStyle: () => ({ objectFit: '', transform: 'none', display: 'block', visibility: 'visible', opacity: '1' }) };
    const fakeChrome = {
      runtime: {
        connect: ({ name }) => {
          assert.equal(name, 'keyleaf-stage-stream');
          connectCount += 1;
          return {
            postMessage: (msg) => posted.push(msg),
            disconnect: () => { disconnectCount += 1; },
            onDisconnect: { addListener() {} },
          };
        },
        sendMessage: async () => ({ ok: true }),
      },
    };
    const createFakeCanvas = (w, h) => ({
      width: w,
      height: h,
      getContext: () => ({
        clearRect() {},
        drawImage() {
          drawCount += 1;
          if (throwSecurityError) {
            const err = new Error('Tainted');
            err.name = 'SecurityError';
            throw err;
          }
        },
        getImageData: () => ({ data: currentRgba }),
      }),
    });

    let deferredEncode = null;
    const controller = sc.createStageCaptureController({
      provider: 'zoom',
      chromeApi: fakeChrome,
      doc: fakeDoc,
      win: fakeWin,
      now: () => nowMs,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 2,
      clearTimeout: () => {},
      createCanvas: createFakeCanvas,
      encodeStageElement: ({ maxWidth, maxHeight }) => {
        if (deferredEncode) {
          return new Promise((resolve) => {
            deferredEncode.resolve = () => resolve({
              width: maxWidth, height: maxHeight, mimeType: 'image/webp', base64: 'UklGRg==', byteLength: 4,
            });
          });
        }
        return Promise.resolve({
          width: maxWidth, height: maxHeight, mimeType: 'image/webp', base64: 'UklGRg==', byteLength: 4,
        });
      },
      onStageStatusChange: (st) => statusUpdates.push(st),
    });

    // Zero-work when disabled
    controller.setInCall(true, { videoId: '999888777' });
    await controller.sampleAndMaybeEmit();
    assert.equal(connectCount, 0, 'Must never connect port when disabled');
    assert.equal(drawCount, 0, 'Must never draw on canvas when disabled');

    // Enable -> connects port; 3 blank WebGL reads trigger stageSource: 'none' while keeping presenting: true
    controller.setEnabled(true);
    assert.equal(connectCount, 1);
    nowMs += 500; await controller.sampleAndMaybeEmit();
    nowMs += 500; await controller.sampleAndMaybeEmit();
    assert.equal(posted.filter((m) => m.type === 'MEET_STAGE_FRAME').length, 0, 'Blank frames must never be emitted');
    assert.equal(statusUpdates.at(-1)?.stageSource, 'none');
    assert.equal(statusUpdates.at(-1)?.presenting, true);

    // Non-blank static scene: 1.0s settle -> immediate crisp 1920x1080 emit, then 0 fps + 4s heartbeats
    currentRgba = makePatternRgba(1);
    nowMs += 500; await controller.sampleAndMaybeEmit(); // baseline tick
    nowMs += 500; await controller.sampleAndMaybeEmit(); // settle tick 1
    nowMs += 500; await controller.sampleAndMaybeEmit(); // settle tick 2 -> emit!
    const framesAfterSettle = posted.filter((m) => m.type === 'MEET_STAGE_FRAME');
    assert.equal(framesAfterSettle.length, 1);
    assert.equal(framesAfterSettle[0].frame.isSettled, true);
    assert.equal(framesAfterSettle[0].frame.stageSource, 'canvas');
    assert.match(framesAfterSettle[0].frame.coreDHash, /^[0-9a-f]{16}$/);

    // Static for 9 seconds -> 0 new frames, heartbeats every 4s carrying probeCoreDHash
    const heartbeatsBefore = posted.filter((m) => m.type === 'MEET_STAGE_HEARTBEAT').length;
    for (let i = 0; i < 18; i += 1) {
      nowMs += 500;
      await controller.sampleAndMaybeEmit();
    }
    assert.equal(posted.filter((m) => m.type === 'MEET_STAGE_FRAME').length, 1, 'Static scene must emit 0 frames');
    const heartbeatsAfter = posted.filter((m) => m.type === 'MEET_STAGE_HEARTBEAT');
    assert.ok(heartbeatsAfter.length >= heartbeatsBefore + 2, 'Expected 4s heartbeats during static scene');
    assert.match(heartbeatsAfter.at(-1).heartbeat.probeCoreDHash, /^[0-9a-f]{16}$/);
    assert.deepEqual(Array.from(heartbeatsAfter.at(-1).heartbeat.stageRectNorm), [0, 0, 750, 750]);

    // Fullscreen 60fps talking-head chatter (all 40 tiles changing every tick): hard cap <= 1 / 4s
    const framesBeforeChatter = posted.filter((m) => m.type === 'MEET_STAGE_FRAME').length;
    for (let tick = 1; tick <= 16; tick += 1) {
      currentRgba = makePatternRgba(tick * 7 + 13);
      nowMs += 500;
      await controller.sampleAndMaybeEmit();
    }
    const chatterFrames = posted.filter((m) => m.type === 'MEET_STAGE_FRAME').slice(framesBeforeChatter);
    assert.ok(chatterFrames.length >= 1 && chatterFrames.length <= 3, `Expected chatter cap <= 1/4s over 8s, got ${chatterFrames.length}`);
    for (let i = 1; i < chatterFrames.length; i += 1) {
      const gap = chatterFrames[i].frame.capturedAtMs - chatterFrames[i - 1].frame.capturedAtMs;
      assert.ok(gap >= 2500, `Expected motion/chatter gap >= 2500ms, got ${gap}`);
    }
    assert.ok(chatterFrames.some((f) => f.frame.chatterTileRatio >= 0.75 && f.frame.width <= 1280));

    // Monotonic captureEpoch prevents post-purge async encode leak!
    const framesBeforeEpochTest = posted.filter((m) => m.type === 'MEET_STAGE_FRAME').length;
    currentRgba = makePatternRgba(99);
    deferredEncode = {};
    nowMs += 5000;
    const inflight = controller.sampleAndMaybeEmit({ forcePauseSettle: true });
    assert.equal(typeof deferredEncode.resolve, 'function', 'Expected async encode to be in flight');
    controller.bumpEpochAndPurge('ad_started', 4000, { includeProbe: true });
    deferredEncode.resolve();
    await inflight;
    deferredEncode = null;
    assert.equal(
      posted.filter((m) => m.type === 'MEET_STAGE_FRAME').length,
      framesBeforeEpochTest,
      'Stale in-flight encode must NEVER emit after captureEpoch bump',
    );
    assert.equal(posted.at(-1).type, 'MEET_STAGE_PURGE');
    assert.equal(posted.at(-1).purge.reason, 'ad_started');
    assert.equal(posted.at(-1).purge.windowMs, 4000);

    // SecurityError taint guard transitions to stageSource: 'none'
    throwSecurityError = true;
    nowMs += 500;
    await controller.sampleAndMaybeEmit();
    assert.equal(statusUpdates.at(-1)?.stageSource, 'none');

    // Continuous partial motion (10/40 tiles moving -> chatterTileRatio < 0.75) hard-capped at <= 1 / 2500ms
    throwSecurityError = false;
    const partialVideo = {
      tagName: 'VIDEO',
      videoWidth: 1920,
      videoHeight: 1080,
      readyState: 4,
      isConnected: true,
      style: { objectFit: 'contain' },
      getAttribute: () => null,
      closest: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540 }),
    };
    const partialPosted = [];
    let partialTick = 0;
    let partialNow = 50_000;
    const partialController = sc.createStageCaptureController({
      provider: 'meet',
      chromeApi: {
        runtime: {
          connect: () => ({ postMessage: (m) => partialPosted.push(m), disconnect() {}, onDisconnect: { addListener() {} } }),
          sendMessage: async () => ({ ok: true }),
        },
      },
      doc: { hidden: false, querySelectorAll: (sel) => (sel === 'video' ? [partialVideo] : []) },
      win: { innerWidth: 1280, innerHeight: 720, getComputedStyle: () => ({ objectFit: 'contain', transform: 'none', display: 'block', visibility: 'visible', opacity: '1' }) },
      now: () => partialNow,
      setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 2, clearTimeout: () => {},
      createCanvas: (w, h) => ({
        width: w, height: h,
        getContext: () => ({
          clearRect() {},
          drawImage() {},
          getImageData: () => {
            const base = makePatternRgba(1);
            // Scroll central code pane (18/40 = 0.45 < 0.75 chatter ratio) with moving high-contrast bands
            for (let y = 18; y < 72; y += 1) {
              for (let x = 40; x < 160; x += 1) {
                const idx = (y * 160 + x) * 4;
                const band = ((x + partialTick * 23) % 40) < 20 ? 230 : 30;
                base[idx] = band;
                base[idx + 1] = band;
                base[idx + 2] = band;
              }
            }
            return { data: base };
          },
        }),
      }),
      encodeStageElement: async ({ maxWidth, maxHeight }) => ({
        width: maxWidth, height: maxHeight, mimeType: 'image/webp', base64: 'UklGRg==', byteLength: 4,
      }),
    });
    partialController.setInCall(true, { videoId: 'abc-defg-hij' });
    partialController.setEnabled(true);
    for (let i = 1; i <= 14; i += 1) {
      partialTick = i;
      partialNow += 500;
      await partialController.sampleAndMaybeEmit();
    }
    const partialFrames = partialPosted.filter((m) => m.type === 'MEET_STAGE_FRAME');
    assert.ok(partialFrames.length >= 2 && partialFrames.length <= 3, `Expected <= 1/2.5s over 7s, got ${partialFrames.length}`);
    for (let i = 1; i < partialFrames.length; i += 1) {
      const gap = partialFrames[i].frame.capturedAtMs - partialFrames[i - 1].frame.capturedAtMs;
      assert.ok(gap >= 2500, `Expected continuous motion gap >= 2500ms, got ${gap}`);
      assert.ok(partialFrames[i].frame.width <= 1280);
    }
    partialController.destroy();

    // DRM pinned YouTube video falls back cleanly to stageSource: 'none' while keeping presenting: true
    const drmVideo = { ...partialVideo, mediaKeys: {} };
    const drmCandidate = sc.selectStageCandidate(
      { hidden: false },
      { innerWidth: 1280, innerHeight: 720, getComputedStyle: () => ({ objectFit: 'contain', transform: 'none' }) },
      { provider: 'youtube', selectPinnedElement: () => drmVideo },
    );
    assert.equal(drmCandidate.element, null);
    assert.equal(drmCandidate.stageSource, 'none');
    assert.equal(drmCandidate.presenting, true);
    assert.equal(drmCandidate.blockedReason, 'drm');

    // Disabling immediately disconnects port
    controller.setEnabled(false);
    assert.equal(disconnectCount, 1, 'Disabling stage capture must disconnect port immediately');
  });

  await runTest('youtube-content.js enforces routes, #movie_player pinning, ad suppression + 600ms settle, SPA 90s purge, pause settle, and rolling caption dedup', async () => {
    const stageSrc = fs.readFileSync(path.join(__dirname, 'stage-capture.js'), 'utf8');
    const ytSrc = fs.readFileSync(path.join(__dirname, 'youtube-content.js'), 'utf8');
    const sandbox = {
      Uint8Array, Uint8ClampedArray, Float32Array, WeakMap, Set, Map, Array, Object, Math, Number, String, Boolean, JSON, Date, Promise, URLSearchParams,
      btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
      Buffer,
      setTimeout, clearTimeout, setInterval, clearInterval,
      __KeyleafDisableAutoMount: true,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(stageSrc, sandbox);
    vm.runInNewContext(ytSrc, sandbox);
    const yt = sandbox.__KeyleafYouTubeInternals;
    assert.ok(yt);

    // 1. URL route matching
    const plain = (v) => JSON.parse(JSON.stringify(v));
    assert.deepEqual(plain(yt.parseYouTubeRoute({ protocol: 'https:', hostname: 'www.youtube.com', pathname: '/watch', search: '?v=dQw4w9WgXcQ' })), { active: true, videoId: 'dQw4w9WgXcQ', isLive: false });
    assert.deepEqual(plain(yt.parseYouTubeRoute({ protocol: 'https:', hostname: 'm.youtube.com', pathname: '/watch', search: '?v=AbCdEf12345&t=12' })), { active: true, videoId: 'AbCdEf12345', isLive: false });
    assert.deepEqual(plain(yt.parseYouTubeRoute({ protocol: 'https:', hostname: 'www.youtube.com', pathname: '/live/LiveStream123', search: '' })), { active: true, videoId: 'LiveStream123', isLive: true });
    for (const [pathname, search] of [['/', ''], ['/results', '?search_query=math'], ['/feed/subscriptions', ''], ['/shorts/AbCdEf12345', ''], ['/watch', '?v=bad']]) {
      assert.equal(yt.parseYouTubeRoute({ protocol: 'https:', hostname: 'www.youtube.com', pathname, search }).active, false, pathname);
    }

    // 2. Rolling YouTubeCaptionTracker: 1-word trailing ASR revision + 2-line scroll dedup + seeked reset
    let nowMs = 1_000_000;
    const emittedLines = [];
    const tracker = yt.createYouTubeCaptionTracker({
      now: () => nowMs,
      setTimeout: () => 1,
      clearTimeout: () => {},
      onEmit: (line) => emittedLines.push(line),
    });

    const first = tracker.processVisibleText('Let us solve two ex', { videoId: 'vid123456', speaker: '3Blue1Brown', now: nowMs });
    assert.ok(first);
    assert.equal(first.provider, 'youtube');
    assert.equal(first.speaker, '3Blue1Brown');
    assert.equal(first.timestampMs, nowMs);
    const firstLineId = first.lineId;

    // 1-word trailing ASR revision ("ex" -> "x") updates SAME lineId in-place!
    nowMs += 300;
    const revised = tracker.processVisibleText('solve two x plus five', { videoId: 'vid123456', speaker: '3Blue1Brown', now: nowMs });
    assert.ok(revised);
    assert.equal(revised.lineId, firstLineId, '1-word trailing ASR revision must keep same lineId');
    assert.equal(revised.text, 'Let us solve two x plus five');

    // 2-line scroll dedup: overlap stripped cleanly
    nowMs += 700;
    const scrolled = tracker.processVisibleText('two x plus five equals eleven.', { videoId: 'vid123456', speaker: '3Blue1Brown', now: nowMs });
    assert.ok(scrolled);
    assert.equal(scrolled.lineId, firstLineId);
    assert.equal(scrolled.text, 'Let us solve two x plus five equals eleven.');

    // After sentence boundary, next utterance mints a NEW lineId with fresh < 1s wall-clock timestamp
    nowMs += 800;
    const nextSentence = tracker.processVisibleText('equals eleven. Now divide by two', { videoId: 'vid123456', speaker: '3Blue1Brown', now: nowMs });
    assert.ok(nextSentence);
    assert.notEqual(nextSentence.lineId, firstLineId);
    assert.equal(nextSentence.text, 'Now divide by two');
    assert.equal(nextSentence.timestampMs, nowMs);

    // Seek resets tail so replaying earlier caption emits cleanly
    tracker.handleSeek();
    nowMs += 500;
    const afterSeek = tracker.processVisibleText('Let us solve two x', { videoId: 'vid123456', speaker: '3Blue1Brown', now: nowMs });
    assert.ok(afterSeek);
    assert.notEqual(afterSeek.lineId, nextSentence.lineId);
    assert.equal(afterSeek.text, 'Let us solve two x');

    // 3. Full companion lifecycle: strict video pin, ad suppression + 600ms settle, pause settle, SPA purge, dynamic CC toggle
    const hoverVideo = createFakeElement('video', { class: 'hover-preview' });
    hoverVideo.videoWidth = 1280;
    hoverVideo.videoHeight = 720;
    hoverVideo.readyState = 4;
    const mainVideoListeners = new Map();
    const mainVideo = createFakeElement('video', { class: 'html5-main-video' });
    mainVideo.videoWidth = 1280;
    mainVideo.videoHeight = 720;
    mainVideo.readyState = 4;
    mainVideo.isConnected = true;
    mainVideo.style = { objectFit: 'contain' };
    mainVideo.getBoundingClientRect = () => ({ left: 0, top: 60, width: 960, height: 540, right: 960, bottom: 600 });
    mainVideo.addEventListener = (ev, fn) => mainVideoListeners.set(ev, fn);
    mainVideo.removeEventListener = (ev) => mainVideoListeners.delete(ev);

    const playerEl = createFakeElement('div', { id: 'movie_player', class: 'html5-video-player' }, [mainVideo]);
    const channelEl = createFakeElement('a', { class: 'slim-owner-channel-name' }, [], 'MIT OCW');
    const docRoot = createFakeElement('body', {}, [hoverVideo, playerEl, channelEl]);
    docRoot.title = 'Linear Algebra Lecture 1 - YouTube';
    docRoot.hidden = false;
    docRoot.addEventListener = () => {};
    docRoot.removeEventListener = () => {};
    // Support descendant selectors used by youtube-content.js
    const origQuery = docRoot.querySelector.bind(docRoot);
    docRoot.querySelector = (sel) => {
      if (sel === '#movie_player') return playerEl;
      if (sel === '.slim-owner-channel-name') return channelEl;
      return origQuery(sel);
    };
    const origPlayerQuery = playerEl.querySelector.bind(playerEl);
    playerEl.querySelector = (sel) => {
      if (sel === 'video.html5-main-video') return mainVideo;
      if (sel === 'video') return mainVideo;
      return origPlayerQuery(sel);
    };

    assert.equal(yt.findYouTubeMainVideo(docRoot), mainVideo, 'Must strictly pin #movie_player video.html5-main-video');

    const sentMessages = [];
    const portMessages = [];
    const scheduledTimeouts = [];
    let mutationCb = null;
    let runtimeMsgListener = null;
    const fakeWin = {
      innerWidth: 1280,
      innerHeight: 720,
      location: { protocol: 'https:', hostname: 'www.youtube.com', pathname: '/watch', search: '?v=videoAAA111' },
      getComputedStyle: () => ({ objectFit: 'contain', transform: 'none', display: 'block', visibility: 'visible', opacity: '1' }),
      addEventListener() {},
      removeEventListener() {},
    };
    const fakeChrome = {
      runtime: {
        id: 'keyleaf-ext',
        onMessage: {
          addListener: (fn) => { runtimeMsgListener = fn; },
          removeListener() {},
        },
        sendMessage: (msg, cb) => {
          sentMessages.push(msg);
          if (msg.type === 'MEET_CALL_STATUS') cb?.({ ok: true, stageCaptureEnabled: true });
          else cb?.({ ok: true });
        },
        connect: () => ({
          postMessage: (msg) => portMessages.push(msg),
          disconnect() {},
          onDisconnect: { addListener() {} },
        }),
      },
    };
    const patternPixels = new Uint8ClampedArray(160 * 90 * 4);
    for (let i = 0; i < 160 * 90; i += 1) {
      const v = (i * 13) % 220 + 20;
      patternPixels[i * 4] = v;
      patternPixels[i * 4 + 1] = (v + 40) % 255;
      patternPixels[i * 4 + 2] = 255 - v;
      patternPixels[i * 4 + 3] = 255;
    }

    const companion = yt.startYouTubeCompanion({
      doc: docRoot,
      win: fakeWin,
      chromeApi: fakeChrome,
      stageCaptureApi: sandbox.__KeyleafStageCapture,
      MutationObserver: class {
        constructor(cb) { mutationCb = cb; }
        observe() {}
        disconnect() {}
      },
      now: () => nowMs,
      setTimeout: (cb, delay) => {
        const entry = { cb, delay, cancelled: false };
        scheduledTimeouts.push(entry);
        return entry;
      },
      clearTimeout: (entry) => { if (entry) entry.cancelled = true; },
      setInterval: () => 1,
      clearInterval: () => {},
      createCanvas: (w, h) => ({
        width: w, height: h,
        getContext: () => ({
          clearRect() {},
          drawImage() {},
          getImageData: () => ({ data: patternPixels }),
        }),
      }),
      encodeStageElement: async ({ maxWidth, maxHeight }) => ({
        width: maxWidth, height: maxHeight, mimeType: 'image/webp', base64: 'UklGRg==', byteLength: 4,
      }),
    });

    try {
      // Initial status reports active YouTube video
      const initStatus = sentMessages.find((m) => m.type === 'MEET_CALL_STATUS');
      assert.equal(initStatus.inCall, true);
      assert.equal(initStatus.provider, 'youtube');
      assert.equal(initStatus.callCode, 'videoAAA111');
      assert.equal(initStatus.presenting, true);
      assert.equal(initStatus.adPlaying, false);

      // Pause keeps presenting: true and performs immediate settle snap
      const framesBeforePause = portMessages.filter((m) => m.type === 'MEET_STAGE_FRAME').length;
      mainVideoListeners.get('pause')?.();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(companion.getState().stage.presenting, true);
      assert.ok(portMessages.filter((m) => m.type === 'MEET_STAGE_FRAME').length > framesBeforePause, 'Pause must trigger immediate settle snap');

      // Toggling CC on later inside #movie_player is caught dynamically
      const captionSeg = createFakeElement('span', { class: 'ytp-caption-segment' }, [], 'Eigenvalues determine stability');
      const captionContainer = createFakeElement('div', { class: 'ytp-caption-window-container' }, [captionSeg]);
      playerEl.children.push(captionContainer);
      captionContainer.parentElement = playerEl;
      mutationCb();
      const debounceTask = scheduledTimeouts.find((t) => !t.cancelled && t.delay === 250);
      assert.ok(debounceTask, 'Expected 250ms caption scan debounce');
      debounceTask.cb();
      const ytCaptionMsg = sentMessages.find((m) => m.type === 'MEET_CAPTION_LINE');
      assert.ok(ytCaptionMsg);
      assert.equal(ytCaptionMsg.provider, 'youtube');
      assert.equal(ytCaptionMsg.line.speaker, 'MIT OCW');
      assert.equal(ytCaptionMsg.line.text, 'Eigenvalues determine stability');

      // Ad starts -> immediate presenting: false, adPlaying: true, MEET_STAGE_PURGE 4000ms ad_started, captions suppressed
      playerEl.attributes.class = 'html5-video-player ad-showing';
      mutationCb();
      const adStatus = sentMessages.filter((m) => m.type === 'MEET_CALL_STATUS').at(-1);
      assert.equal(adStatus.presenting, false);
      assert.equal(adStatus.adPlaying, true);
      assert.equal(adStatus.stageSource, 'none');
      const adPurge = portMessages.filter((m) => m.type === 'MEET_STAGE_PURGE').at(-1);
      assert.equal(adPurge.purge.reason, 'ad_started');
      assert.equal(adPurge.purge.windowMs, 4000);
      assert.match(adPurge.purge.probeCoreDHash, /^[0-9a-f]{16}$/);

      // Captions during ad are suppressed
      const captionsBeforeAdText = sentMessages.filter((m) => m.type === 'MEET_CAPTION_LINE').length;
      captionSeg._text = 'Buy our product today!';
      companion.scanCaptionsNow();
      assert.equal(sentMessages.filter((m) => m.type === 'MEET_CAPTION_LINE').length, captionsBeforeAdText);

      // Ad ends -> waits 600ms post-ad settle before restoring presenting: true
      playerEl.attributes.class = 'html5-video-player';
      mutationCb();
      assert.equal(companion.getState().adPlaying, true, 'Must stay suppressed during 600ms post-ad settle');
      const postAdTask = scheduledTimeouts.find((t) => !t.cancelled && t.delay === 600);
      assert.ok(postAdTask, 'Expected 600ms post-ad settle timer');
      postAdTask.cb();
      assert.equal(companion.getState().adPlaying, false);
      const restoredStatus = sentMessages.filter((m) => m.type === 'MEET_CALL_STATUS').at(-1);
      assert.equal(restoredStatus.presenting, true);
      assert.equal(restoredStatus.adPlaying, false);

      // SPA video switch -> bumps captureEpoch and emits MEET_STAGE_PURGE 90_000ms video_switched
      const epochBeforeNav = companion.getState().stage.captureEpoch;
      companion.onNavigateStart();
      fakeWin.location.search = '?v=videoBBB222';
      companion.onNavigateFinish();
      assert.ok(companion.getState().stage.captureEpoch > epochBeforeNav);
      const switchPurge = portMessages.filter((m) => m.type === 'MEET_STAGE_PURGE').at(-1);
      assert.equal(switchPurge.purge.reason, 'video_switched');
      assert.equal(switchPurge.purge.windowMs, 90_000);

      // SPA leave to home '/' -> emits MEET_STAGE_PURGE 90_000ms session_ended + inCall: false
      fakeWin.location.pathname = '/';
      fakeWin.location.search = '';
      companion.onNavigateFinish();
      const endPurge = portMessages.filter((m) => m.type === 'MEET_STAGE_PURGE').at(-1);
      assert.equal(endPurge.purge.reason, 'session_ended');
      assert.equal(endPurge.purge.windowMs, 90_000);
      assert.equal(sentMessages.filter((m) => m.type === 'MEET_CALL_STATUS').at(-1).inCall, false);

      // REFRESH_MEET_CALL_STATUS and STAGE_CAPTURE_CONTROL work from extension runtime
      assert.equal(typeof runtimeMsgListener, 'function');
      runtimeMsgListener({ type: 'STAGE_CAPTURE_CONTROL', enabled: false }, { id: 'keyleaf-ext' });
      assert.equal(companion.getState().stage.enabled, false);
    } finally {
      companion.destroy();
    }
  });

  await runTest('background.js and sidepanel.js enforce YouTube stage stream security, Base64 cap, callStatus.windowId, zero sessionStorage frames, and Transferable ArrayBuffer relay', async () => {
    // 1. background.js stage stream & subscription tests
    const bgSandbox = { URL };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'workspace-config.js'), 'utf8'), bgSandbox);
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), bgSandbox);
    const clone = (v) => JSON.parse(JSON.stringify(v));
    const extensionUrl = 'chrome-extension://keyleaf/';
    const panelSender = { url: extensionUrl + 'sidepanel.html', frameId: 0 };
    const ytSender = (tabId, windowId, url = 'https://www.youtube.com/watch?v=AbCdEf12345', active = true) =>
      ({ url, frameId: 0, tab: { id: tabId, windowId, active } });

    const broadcasts = [];
    const tabMessages = [];
    const sessionMemory = {};
    const tabListeners = {};
    let connectListener;
    const events = (reg = () => {}) => ({ addListener: reg });
    const area = (mem) => ({
      get: async (keys) => Object.fromEntries([keys].flat().map((k) => [k, mem[k]])),
      set: async (data) => Object.assign(mem, clone(data)),
      remove: async (keys) => [keys].flat().forEach((k) => delete mem[k]),
      setAccessLevel: async () => {},
    });
    const fakeChrome = {
      storage: { local: area({}), session: area(sessionMemory), sync: area({}), onChanged: events() },
      sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
      runtime: {
        getURL: (name) => extensionUrl + name,
        onInstalled: events(),
        onStartup: events(),
        onMessage: events(),
        onConnect: events((fn) => { connectListener = fn; }),
      },
      tabs: {
        onRemoved: events(),
        onDetached: events(),
        onAttached: events(),
        onActivated: events((fn) => { tabListeners.activated = fn; }),
        onUpdated: events((fn) => { tabListeners.updated = fn; }),
        sendMessage: async (...args) => tabMessages.push(args),
      },
      windows: { onRemoved: events() },
    };

    const controller = bgSandbox.__KeyleafCreateBackgroundController(fakeChrome);
    controller.install();
    const call = (msg, sender) => new Promise((resolve) => {
      if (!controller.handleRuntimeMessage(msg, sender, resolve)) resolve(null);
    });

    // Connect panel for window 9
    let panelDisconnect;
    let panelRecv;
    connectListener({
      name: 'keyleaf-meeting-panel',
      sender: panelSender,
      onMessage: events((fn) => { panelRecv = fn; }),
      onDisconnect: events((fn) => { panelDisconnect = fn; }),
      postMessage: (msg) => broadcasts.push(clone(msg)),
    });
    panelRecv({ windowId: 9 });
    await new Promise((r) => setImmediate(r));

    // Register YouTube tab 41 -> initially stageCaptureEnabled is false (not subscribed yet)
    const ytTab = ytSender(41, 9);
    const resBeforeSub = await call({
      type: 'MEET_CALL_STATUS', inCall: true, provider: 'youtube', callCode: 'AbCdEf12345', callTitle: 'Calculus 101',
      presenting: true, adPlaying: false, stageSource: 'video', stageDimensions: { width: 1280, height: 720 },
    }, ytTab);
    assert.equal(resBeforeSub.stageCaptureEnabled, false);

    // Subscribe window 9 -> enables tab 41 and returns stageCaptureEnabled: true
    assert.equal((await call({ type: 'STAGE_CAPTURE_SUBSCRIBE', windowId: 9, enabled: true }, panelSender)).enabled, true);
    assert.deepEqual(clone(tabMessages.at(-1)), [41, { type: 'STAGE_CAPTURE_CONTROL', enabled: true }, { frameId: 0 }]);
    const resAfterSub = await call({ type: 'MEET_CALL_STATUS', inCall: true, provider: 'youtube', callCode: 'AbCdEf12345' }, ytTab);
    assert.equal(resAfterSub.stageCaptureEnabled, true);

    // Unauthorized stage stream ports are disconnected immediately
    let badDisconnected = 0;
    connectListener({ name: 'keyleaf-stage-stream', sender: { ...ytTab, frameId: 1 }, disconnect: () => { badDisconnected += 1; }, onMessage: events(), onDisconnect: events() });
    connectListener({ name: 'keyleaf-stage-stream', sender: ytSender(41, 9, 'https://www.youtube.com/shorts/AbCdEf12345'), disconnect: () => { badDisconnected += 1; }, onMessage: events(), onDisconnect: events() });
    connectListener({ name: 'keyleaf-stage-stream', sender: ytSender(41, 9, 'https://evil.example/watch?v=AbCdEf12345'), disconnect: () => { badDisconnected += 1; }, onMessage: events(), onDisconnect: events() });
    assert.equal(badDisconnected, 3);

    // Authorized YouTube stage stream port
    let stageOnMsg;
    let goodDisconnected = 0;
    connectListener({
      name: 'keyleaf-stage-stream',
      sender: ytTab,
      disconnect: () => { goodDisconnected += 1; },
      onMessage: events((fn) => { stageOnMsg = fn; }),
      onDisconnect: events(),
    });
    assert.equal(goodDisconnected, 0);

    // Oversized Base64 (> 560_000) MUST be dropped!
    stageOnMsg({
      type: 'MEET_STAGE_FRAME',
      frame: {
        frameId: 'too-big', stageSource: 'video', mimeType: 'image/webp', width: 1280, height: 720,
        webpBase64: 'A'.repeat(560_001), capturedAtMs: 1000, dHash: '0123456789abcdef', coreDHash: '0123456789abcdef',
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(broadcasts.filter((m) => m.type === 'MEET_STAGE_FRAME').length, 0, 'Oversized Base64 frame must be dropped');

    // Valid frame -> relayed with callStatus: { windowId: 9 }, NEVER persisted in storage.session
    const validBase64 = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary').toString('base64');
    stageOnMsg({
      type: 'MEET_STAGE_FRAME',
      frame: {
        frameId: 'yt-ok-1', stageSource: 'video', mimeType: 'image/webp', width: 1280, height: 720,
        sourceWidth: 1280, sourceHeight: 720, webpBase64: validBase64, byteLength: 16,
        capturedAtMs: 2000, dHash: '0123456789abcdef', coreDHash: 'fedcba9876543210',
        stageRectNorm: [50, 0, 800, 900], stageRectReliable: true, nonChatterMad: 0.4, isSettled: true, chatterTileRatio: 0, captureEpoch: 1,
      },
    });
    stageOnMsg({
      type: 'MEET_STAGE_HEARTBEAT',
      heartbeat: {
        presenting: true, adPlaying: false, stageSource: 'video', capturedAtMs: 6000,
        probeCoreDHash: 'fedcba9876543210', stageRectNorm: [50, 0, 800, 900], stageRectReliable: true, probeLowMotion: true, nonChatterMad: 0.2, captureEpoch: 1,
      },
    });
    await new Promise((r) => setImmediate(r));
    const relayedFrame = broadcasts.find((m) => m.type === 'MEET_STAGE_FRAME');
    const relayedHeartbeat = broadcasts.find((m) => m.type === 'MEET_STAGE_HEARTBEAT');
    assert.equal(relayedFrame?.callStatus?.windowId, 9);
    assert.equal(relayedFrame?.frame?.provider, 'youtube');
    assert.equal(relayedHeartbeat?.callStatus?.windowId, 9);
    assert.equal(JSON.stringify(sessionMemory).includes(validBase64), false, 'Stage frames must NEVER be persisted in chrome.storage.session');

    // tabs.onActivated disables previous tab 41
    tabListeners.activated({ tabId: 42, windowId: 9 });
    assert.ok(tabMessages.some(([id, msg]) => id === 41 && msg.type === 'STAGE_CAPTURE_CONTROL' && msg.enabled === false));

    // tabs.onUpdated leaving YouTube /watch -> / ends call and broadcasts MEET_STAGE_PURGE session_ended with callStatus: { windowId: 9 }
    tabListeners.updated(41, { url: 'https://www.youtube.com/' }, { id: 41, windowId: 9 });
    await new Promise((r) => setImmediate(r));
    const urlPurge = broadcasts.find((m) => m.type === 'MEET_STAGE_PURGE' && m.purge?.reason === 'session_ended');
    assert.equal(urlPurge?.callStatus?.windowId, 9);
    assert.equal(urlPurge?.purge?.windowMs, 90_000);

    // Panel disconnect clears stageSubscribedWindows
    panelDisconnect();
    const resAfterDisconnect = await call({ type: 'MEET_CALL_STATUS', inCall: true, provider: 'youtube', callCode: 'NextVid1234' }, ytSender(41, 9, 'https://www.youtube.com/watch?v=NextVid1234'));
    assert.equal(resAfterDisconnect.stageCaptureEnabled, false);

    // 2. sidepanel.js YouTube badge, STAGE_CAPTURE_SUBSCRIBE, and gated Base64 -> Transferable ArrayBuffer relay
    const windowId = 9;
    const posts = [];
    const sentRuntime = [];
    const elements = new Map();
    const spMemory = { local: {}, sync: {} };
    let spReceive;
    const challenges = [];
    function spEl() {
      const listeners = new Map();
      const attrs = new Map();
      const children = [];
      const n = {
        children, dataset: {}, hidden: false, disabled: false, value: '', textContent: '',
        setAttribute: (k, v) => attrs.set(k, v),
        removeAttribute: (k) => attrs.delete(k),
        getAttribute: (k) => attrs.get(k),
        addEventListener: (ev, fn) => listeners.set(ev, fn),
        trigger: (ev, arg) => listeners.get(ev)?.(arg),
        append: (...items) => children.push(...items),
        appendChild: (c) => children.push(c),
        querySelector: () => null,
      };
      return n;
    }
    const getNode = (id) => { if (!elements.has(id)) elements.set(id, spEl()); return elements.get(id); };
    getNode('vn-workspace-frame').contentWindow = {
      postMessage: (message, origin, [port]) => challenges.push({ message, origin, port }),
    };
    class TransferChannel {
      constructor() {
        this.port1 = { postMessage: (message, transferables) => posts.push({ message, transferables }), close() {} };
        this.port2 = { reply: (data) => this.port1.onmessage({ data }), close() {} };
      }
    }
    const spArea = (bucket) => ({
      get: async (k) => ({ [k]: spMemory[bucket][k] }),
      set: async (u) => Object.assign(spMemory[bucket], u),
    });
    const spSandbox = {
      URL, AbortController, Date, Uint8Array, ArrayBuffer, MessageChannel: TransferChannel,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      fetch: async () => ({ ok: true }),
      setTimeout: () => 1, clearTimeout() {}, setInterval() {},
      document: { documentElement: spEl(), getElementById: getNode, createElement: spEl },
      window: { matchMedia: () => ({ matches: false }) },
      chrome: {
        windows: { getCurrent: async () => ({ id: windowId }) },
        storage: { local: spArea('local'), sync: spArea('sync'), onChanged: { addListener() {} } },
        runtime: {
          id: 'keyleaf',
          getURL: (f) => extensionUrl + f,
          connect: () => ({
            onMessage: { addListener: (fn) => { spReceive = fn; } },
            onDisconnect: { addListener() {} },
            postMessage() {},
          }),
          sendMessage: async (msg) => {
            sentRuntime.push(msg);
            const preferences = spSandbox.__KeyleafWorkspaceConfig.readWorkspacePreferences(spMemory.sync.keyleaf_meeting_workspace_v1);
            return { ok: true, preferences, approvedAddress: null };
          },
        },
      },
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'workspace-config.js'), 'utf8'), spSandbox);
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'sidepanel.js'), 'utf8'), spSandbox);
    await new Promise((r) => setImmediate(r));

    // Before handshake: frame MUST NOT be relayed
    spReceive({
      type: 'MEET_STAGE_FRAME',
      callStatus: { windowId },
      frame: { frameId: 'pre-handshake', webpBase64: validBase64, width: 1280, height: 720, mimeType: 'image/webp' },
    });
    assert.equal(posts.length, 0);

    // Complete workspace handshake -> sends STAGE_CAPTURE_SUBSCRIBE enabled: true
    getNode('vn-workspace-frame').trigger('load');
    challenges.at(-1).port.reply({ type: 'WORKSPACE_READY', url: getNode('vn-workspace-frame').getAttribute('src') });
    await new Promise((r) => setImmediate(r));
    assert.ok(sentRuntime.some((m) => m.type === 'STAGE_CAPTURE_SUBSCRIBE' && m.windowId === windowId && m.enabled === true));

    // YouTube badge displays title & ad paused cleanly
    spReceive({
      type: 'MEET_STATUS_SYNC',
      callStatus: { windowId, provider: 'youtube', inCall: true, callCode: 'AbCdEf12345', callTitle: 'Calculus 101', presenting: true, adPlaying: false, stageSource: 'video' },
    });
    assert.equal(getNode('vn-call-badge').textContent, 'YouTube · Calculus 101');
    spReceive({
      type: 'MEET_STATUS_SYNC',
      callStatus: { windowId, provider: 'youtube', inCall: true, callCode: 'AbCdEf12345', callTitle: 'Calculus 101', presenting: false, adPlaying: true, stageSource: 'none' },
    });
    assert.equal(getNode('vn-call-badge').textContent, 'YouTube · Ad paused');

    // Stage frame decoded to Transferable ArrayBuffer, webpBase64 stripped; heartbeat & purge relayed
    spReceive({
      type: 'MEET_STAGE_FRAME',
      callStatus: { windowId },
      frame: { frameId: 'yt-live-1', provider: 'youtube', stageSource: 'video', webpBase64: validBase64, width: 1280, height: 720, mimeType: 'image/webp' },
    });
    spReceive({
      type: 'MEET_STAGE_HEARTBEAT',
      callStatus: { windowId },
      heartbeat: { provider: 'youtube', presenting: true, adPlaying: false, stageSource: 'video', probeCoreDHash: 'fedcba9876543210' },
    });
    spReceive({
      type: 'MEET_STAGE_PURGE',
      callStatus: { windowId },
      purge: { provider: 'youtube', reason: 'ad_started', windowMs: 4000 },
    });

    const framePost = posts.find((p) => p.message.type === 'MEET_STAGE_FRAME');
    assert.ok(framePost, 'Expected MEET_STAGE_FRAME forwarded over MessageChannel');
    assert.equal(framePost.message.source, 'keyleaf-meet-extension');
    assert.equal(framePost.message.frame.webpBase64, undefined, 'webpBase64 must be stripped after decode');
    assert.ok(framePost.message.frame.encodedBuffer instanceof spSandbox.ArrayBuffer);
    assert.equal(framePost.message.frame.byteLength, 16);
    assert.equal(framePost.transferables.length, 1);
    assert.equal(framePost.transferables[0], framePost.message.frame.encodedBuffer);
    assert.ok(posts.some((p) => p.message.type === 'MEET_STAGE_HEARTBEAT' && p.message.heartbeat.probeCoreDHash === 'fedcba9876543210'));
    assert.ok(posts.some((p) => p.message.type === 'MEET_STAGE_PURGE' && p.message.purge.reason === 'ad_started'));

    // Switching to captionsOnly unsubscribes stage capture and blocks stage frame decode/forwarding
    const postsBeforeCaptionsOnly = posts.length;
    getNode('vn-captions-only-btn').trigger('click');
    await new Promise((r) => setImmediate(r));
    spMemory.sync.keyleaf_meeting_workspace_v1 = { url: 'http://127.0.0.1:5173', captionsOnly: true };
    getNode('vn-captions-only-btn').trigger('click');
    await new Promise((r) => setImmediate(r));
    assert.ok(
      sentRuntime.some((m) => m.type === 'STAGE_CAPTURE_SUBSCRIBE' && m.windowId === windowId && m.enabled === false),
      'Switching to captionsOnly must unsubscribe stage capture',
    );
    spReceive({
      type: 'MEET_STAGE_FRAME',
      callStatus: { windowId },
      frame: { frameId: 'blocked-captions-only', provider: 'youtube', stageSource: 'video', webpBase64: validBase64, width: 1280, height: 720, mimeType: 'image/webp' },
    });
    assert.equal(posts.length, postsBeforeCaptionsOnly, 'Stage frames must be blocked when captionsOnly is active');
  });

  await runTest('Security hardening regressions (HIGH-3 canvas taint/rejection, MEDIUM-4 async race/cross-tab purge/clamping, LOW-1 nav timeout/pagehide, LOW-3 fallback Base64/XSS)', async () => {
    const unhandledRejections = [];
    const onUnhandled = (reason) => unhandledRejections.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      // 1. [HIGH-3] Canvas taint-poisoning recovery + canvasToBlob rejection handling (zero unhandled rejections)
      const stageSrc = fs.readFileSync(path.join(__dirname, 'stage-capture.js'), 'utf8');
      const scSandbox = {
        Uint8Array, Uint8ClampedArray, Float32Array, WeakMap, Set, Map, Array, Object, Math, Number, String, Boolean, JSON, Date, Promise, Error,
        btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
        Buffer,
        setTimeout, clearTimeout, setInterval, clearInterval,
      };
      scSandbox.globalThis = scSandbox;
      vm.runInNewContext(stageSrc, scSandbox);
      const sc = scSandbox.__KeyleafStageCapture;

      const patternRgba = new Uint8ClampedArray(160 * 90 * 4);
      for (let i = 0; i < 160 * 90; i += 1) {
        const v = ((i * 19) % 210) + 20;
        patternRgba[i * 4] = v;
        patternRgba[i * 4 + 1] = (v + 37) % 255;
        patternRgba[i * 4 + 2] = 255 - v;
        patternRgba[i * 4 + 3] = 255;
      }

      const taintedVideo = {
        tagName: 'VIDEO', id: 'ad-cross-origin', src: 'https://ads.example/cross.mp4',
        videoWidth: 1920, videoHeight: 1080, readyState: 4, isConnected: true,
        style: { objectFit: 'contain' },
        getAttribute: (k) => (k === 'id' ? 'ad-cross-origin' : null),
        closest: () => null,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 675, right: 1200, bottom: 675 }),
        __isCrossOriginTainted: true,
      };
      const cleanVideo = {
        tagName: 'VIDEO', id: 'main-slide-video', src: 'https://meet.google.com/clean.mp4',
        videoWidth: 1280, videoHeight: 720, readyState: 4, isConnected: true,
        style: { objectFit: 'contain' },
        getAttribute: (k) => (k === 'id' ? 'main-slide-video' : null),
        closest: () => null,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540 }),
        __isCrossOriginTainted: false,
      };

      let sensorCanvasesCreated = 0;
      let encodeCanvasesCreated = 0;
      let rejectBlobOnce = true;
      const postedTaint = [];
      const webpBytes = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary');

      // Realistic HTML5 canvas simulation: once a tainted element is drawn onto a canvas instance,
      // THAT canvas instance stays permanently origin-dirty even if a clean element is drawn later!
      const createSpecAccurateCanvas = (w, h) => {
        const isSensor = w === 160 && h === 90;
        if (isSensor) sensorCanvasesCreated += 1;
        else encodeCanvasesCreated += 1;
        let originDirty = false;
        return {
          width: w,
          height: h,
          getContext: () => ({
            clearRect() {},
            drawImage(el) {
              if (el?.__isCrossOriginTainted) originDirty = true;
            },
            getImageData() {
              if (originDirty) {
                const err = new Error('Canvas has been tainted by cross-origin data');
                err.name = 'SecurityError';
                throw err;
              }
              return { data: patternRgba };
            },
          }),
          async convertToBlob() {
            if (originDirty || rejectBlobOnce) {
              rejectBlobOnce = false;
              const err = new Error('Tainted encode canvas');
              err.name = 'SecurityError';
              throw err;
            }
            return {
              type: 'image/webp',
              async arrayBuffer() {
                return webpBytes.buffer.slice(webpBytes.byteOffset, webpBytes.byteOffset + webpBytes.byteLength);
              },
            };
          },
        };
      };

      let scNow = 100_000;
      let activeVideos = [taintedVideo, cleanVideo];
      const taintCtrl = sc.createStageCaptureController({
        provider: 'meet',
        chromeApi: {
          runtime: {
            connect: () => ({ postMessage: (m) => postedTaint.push(m), disconnect() {}, onDisconnect: { addListener() {} } }),
            sendMessage: async () => ({ ok: true }),
          },
        },
        doc: { hidden: false, querySelectorAll: (sel) => (sel === 'video' ? activeVideos : []) },
        win: { innerWidth: 1280, innerHeight: 720, getComputedStyle: () => ({ objectFit: 'contain', transform: 'none', display: 'block', visibility: 'visible', opacity: '1' }) },
        now: () => scNow,
        setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 2, clearTimeout: () => {},
        createCanvas: createSpecAccurateCanvas,
      });

      taintCtrl.setInCall(true, { videoId: 'taint-rec-1' });
      taintCtrl.setEnabled(true); // Tick 1 samples taintedVideo -> SecurityError resets sensorCanvas
      await new Promise((r) => setImmediate(r));
      assert.equal(sensorCanvasesCreated, 1);

      // Next ticks select cleanVideo on a FRESH sensorCanvas (NOT false-tainted!)
      scNow += 500; await taintCtrl.sampleAndMaybeEmit(); // baseline on fresh sensorCanvas
      assert.equal(sensorCanvasesCreated, 2, 'Sensor canvas must be recreated after SecurityError');
      scNow += 500; await taintCtrl.sampleAndMaybeEmit(); // settle tick 1
      scNow += 500; await taintCtrl.sampleAndMaybeEmit(); // settle tick 2 -> convertToBlob throws SecurityError once, resets encodeCanvas, marks cleanVideo tainted!
      assert.equal(encodeCanvasesCreated, 1);

      // Swap in a fresh clean video element -> fresh encodeCanvas succeeds and emits MEET_STAGE_FRAME!
      const freshCleanVideo = { ...cleanVideo, id: 'fresh-slide-video', src: 'https://meet.google.com/fresh.mp4', getAttribute: (k) => (k === 'id' ? 'fresh-slide-video' : null) };
      activeVideos = [taintedVideo, freshCleanVideo];
      scNow += 1500; await taintCtrl.sampleAndMaybeEmit(); // baseline
      scNow += 500; await taintCtrl.sampleAndMaybeEmit(); // settle tick 1
      scNow += 500; await taintCtrl.sampleAndMaybeEmit(); // settle tick 2 -> emits!
      assert.equal(encodeCanvasesCreated, 2, 'Encode canvas must be recreated after SecurityError');
      assert.equal(postedTaint.filter((m) => m.type === 'MEET_STAGE_FRAME').length, 1, 'Clean video must capture after taint recovery');
      taintCtrl.destroy();
      await new Promise((r) => setImmediate(r));
      assert.equal(unhandledRejections.length, 0, 'Must produce zero unhandled promise rejections');

      // 2. [MEDIUM-4] Async STAGE_CAPTURE_SUBSCRIBE vs panel.onDisconnect race, cross-tab purge block, unauthorized port disconnect, and metadata clamping
      const bgSandbox = { URL };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'workspace-config.js'), 'utf8'), bgSandbox);
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), bgSandbox);
      const clone = (v) => JSON.parse(JSON.stringify(v));
      const extUrl = 'chrome-extension://keyleaf/';
      const panelSender = { url: extUrl + 'sidepanel.html', frameId: 0 };
      const ytSender = (tabId, windowId, url = 'https://www.youtube.com/watch?v=AbCdEf12345', active = true) =>
        ({ url, frameId: 0, tab: { id: tabId, windowId, active } });

      // 2a. Pending hydrateIfNeeded() race: subscribe enabled:true then disconnect BEFORE hydration resolves!
      let resolveHydration;
      const raceTabMessages = [];
      let raceConnect;
      const ev = (reg = () => {}) => ({ addListener: reg });
      const raceChrome = {
        storage: {
          local: { get: async () => ({}), set: async () => {}, remove: async () => {}, setAccessLevel: async () => {} },
          sync: { get: async () => ({}), set: async () => {}, remove: async () => {}, setAccessLevel: async () => {} },
          session: {
            get: () => new Promise((resolve) => {
              resolveHydration = () => resolve({
                keyleaf_meet_state_v1: {
                  windows: [{
                    callStatus: {
                      inCall: true, provider: 'youtube', tabId: 41, windowId: 9,
                      callCode: 'AbCdEf12345', callTitle: 'Lecture', updatedAt: Date.now(),
                    },
                    captions: [],
                    captionGeneration: 1,
                  }],
                },
              });
            }),
            set: async () => {},
          },
          onChanged: ev(),
        },
        sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
        runtime: {
          getURL: (n) => extUrl + n,
          onInstalled: ev(), onStartup: ev(), onMessage: ev(),
          onConnect: ev((fn) => { raceConnect = fn; }),
        },
        tabs: {
          onRemoved: ev(), onDetached: ev(), onAttached: ev(), onActivated: ev(), onUpdated: ev(),
          sendMessage: async (...args) => raceTabMessages.push(args),
        },
        windows: { onRemoved: ev() },
      };
      const raceCtrl = bgSandbox.__KeyleafCreateBackgroundController(raceChrome);
      raceCtrl.install();
      let racePanelMsg;
      let racePanelDisconnect;
      raceConnect({
        name: 'keyleaf-meeting-panel',
        sender: panelSender,
        onMessage: ev((fn) => { racePanelMsg = fn; }),
        onDisconnect: ev((fn) => { racePanelDisconnect = fn; }),
        postMessage() {},
      });
      racePanelMsg({ windowId: 9 });
      const subRespPromise = new Promise((resolve) => {
        raceCtrl.handleRuntimeMessage({ type: 'STAGE_CAPTURE_SUBSCRIBE', windowId: 9, enabled: true }, panelSender, resolve);
      });
      // Disconnect side panel WHILE hydrateIfNeeded() is still pending!
      racePanelDisconnect();
      resolveHydration();
      const subResp = await subRespPromise;
      assert.equal(subResp.enabled, false, 'Live subscription state after hydration must reflect panel disconnect');
      assert.equal(
        raceTabMessages.some(([, msg]) => msg?.type === 'STAGE_CAPTURE_CONTROL' && msg.enabled === true),
        false,
        'Disconnected side panel must NEVER enable stage capture after delayed hydration',
      );

      // 2b. Cross-tab MEET_STAGE_PURGE rejection, non-owner/unsubscribed port rejection, and metadata clamping
      const m4Broadcasts = [];
      let m4Connect;
      const memArea = (mem) => ({
        get: async (k) => Object.fromEntries([k].flat().map((key) => [key, mem[key]])),
        set: async (d) => Object.assign(mem, clone(d)),
        remove: async (k) => [k].flat().forEach((key) => delete mem[key]),
        setAccessLevel: async () => {},
      });
      const m4Chrome = {
        storage: { local: memArea({}), session: memArea({}), sync: memArea({}), onChanged: ev() },
        sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
        runtime: {
          getURL: (n) => extUrl + n,
          onInstalled: ev(), onStartup: ev(), onMessage: ev(),
          onConnect: ev((fn) => { m4Connect = fn; }),
        },
        tabs: {
          onRemoved: ev(), onDetached: ev(), onAttached: ev(), onActivated: ev(), onUpdated: ev(),
          sendMessage: async () => {},
        },
        windows: { onRemoved: ev() },
      };
      const m4Ctrl = bgSandbox.__KeyleafCreateBackgroundController(m4Chrome);
      m4Ctrl.install();
      const m4Call = (msg, sender) => new Promise((resolve) => {
        if (!m4Ctrl.handleRuntimeMessage(msg, sender, resolve)) resolve(null);
      });
      let m4PanelMsg;
      let m4PanelDisconnect;
      m4Connect({
        name: 'keyleaf-meeting-panel',
        sender: panelSender,
        onMessage: ev((fn) => { m4PanelMsg = fn; }),
        onDisconnect: ev((fn) => { m4PanelDisconnect = fn; }),
        postMessage: (msg) => m4Broadcasts.push(clone(msg)),
      });
      m4PanelMsg({ windowId: 9 });
      await new Promise((r) => setImmediate(r));

      // Tab 41 active YouTube call; window 9 NOT yet subscribed -> stage stream port MUST be disconnected
      await m4Call({ type: 'MEET_CALL_STATUS', inCall: true, provider: 'youtube', callCode: 'AbCdEf12345' }, ytSender(41, 9));
      let unsubDisc = 0;
      m4Connect({ name: 'keyleaf-stage-stream', sender: ytSender(41, 9), disconnect: () => { unsubDisc += 1; }, onMessage: ev(), onDisconnect: ev() });
      assert.equal(unsubDisc, 1, 'Stage port from unsubscribed window must be disconnected immediately');

      // Subscribe window 9 -> non-owning tab 99 port MUST be disconnected, owning tab 41 accepted
      await m4Call({ type: 'STAGE_CAPTURE_SUBSCRIBE', windowId: 9, enabled: true }, panelSender);
      let nonOwnerDisc = 0;
      m4Connect({ name: 'keyleaf-stage-stream', sender: ytSender(99, 9), disconnect: () => { nonOwnerDisc += 1; }, onMessage: ev(), onDisconnect: ev() });
      assert.equal(nonOwnerDisc, 1, 'Stage port from non-owning tab must be disconnected immediately');

      let ownerPortMsg;
      let ownerDisc = 0;
      m4Connect({
        name: 'keyleaf-stage-stream',
        sender: ytSender(41, 9),
        disconnect: () => { ownerDisc += 1; },
        onMessage: ev((fn) => { ownerPortMsg = fn; }),
        onDisconnect: ev(),
      });
      assert.equal(ownerDisc, 0);

      // Unclamped sourceWidth/sourceHeight/byteLength/capturedAtMs must be strictly clamped!
      const validB64 = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary').toString('base64');
      ownerPortMsg({
        type: 'MEET_STAGE_FRAME',
        frame: {
          frameId: 'clamp-test-1', stageSource: 'video', mimeType: 'image/webp',
          width: 1280, height: 720,
          sourceWidth: -99999, sourceHeight: 1e12, byteLength: 99_999_999, capturedAtMs: 1e15,
          webpBase64: validB64, dHash: '0123456789abcdef', coreDHash: '0123456789abcdef',
        },
      });
      ownerPortMsg({
        type: 'MEET_STAGE_FRAME',
        frame: {
          frameId: 'clamp-test-2', stageSource: 'video', mimeType: 'image/webp',
          width: 1280, height: 720,
          sourceWidth: null, sourceHeight: undefined, byteLength: -50, capturedAtMs: -500,
          webpBase64: validB64, dHash: '0123456789abcdef', coreDHash: '0123456789abcdef',
        },
      });
      await new Promise((r) => setImmediate(r));
      const clampedFrames = m4Broadcasts.filter((m) => m.type === 'MEET_STAGE_FRAME');
      assert.equal(clampedFrames.length, 2);
      assert.equal(clampedFrames[0].frame.sourceWidth, 64);
      assert.equal(clampedFrames[0].frame.sourceHeight, 8192);
      assert.equal(clampedFrames[0].frame.byteLength, 420 * 1024);
      assert.ok(clampedFrames[0].frame.capturedAtMs <= Date.now() + 5000);
      assert.equal(clampedFrames[1].frame.sourceWidth, 1280);
      assert.equal(clampedFrames[1].frame.sourceHeight, 720);
      assert.equal(clampedFrames[1].frame.byteLength, 0);
      assert.ok(clampedFrames[1].frame.capturedAtMs >= 1_700_000_000_000);

      // End call on tab 41 -> unrelated background YouTube homepage tab 99 MUST NOT be able to broadcast MEET_STAGE_PURGE!
      await m4Call({ type: 'MEET_CALL_STATUS', inCall: false, provider: 'youtube', callCode: '' }, ytSender(41, 9, 'https://www.youtube.com/'));
      const purgesBeforeCrossTab = m4Broadcasts.filter((m) => m.type === 'MEET_STAGE_PURGE').length;
      const crossTabRes = await m4Call(
        { type: 'MEET_STAGE_PURGE', purge: { reason: 'session_ended', windowMs: 90_000 } },
        ytSender(99, 9, 'https://www.youtube.com/', false),
      );
      assert.equal(crossTabRes.ok, false, 'Unrelated background YouTube tab must be blocked from MEET_STAGE_PURGE');
      assert.equal(m4Broadcasts.filter((m) => m.type === 'MEET_STAGE_PURGE').length, purgesBeforeCrossTab);

      // Previous owner tab 41 CAN still emit its final purge while window is subscribed,
      // and is blocked once panel disconnects!
      const ownerPurgeRes = await m4Call(
        { type: 'MEET_STAGE_PURGE', purge: { reason: 'session_ended', windowMs: 90_000 } },
        ytSender(41, 9, 'https://www.youtube.com/', true),
      );
      assert.equal(ownerPurgeRes.ok, true);
      m4PanelDisconnect();
      const unsubPurgeRes = await m4Call(
        { type: 'MEET_STAGE_PURGE', purge: { reason: 'session_ended', windowMs: 90_000 } },
        ytSender(41, 9, 'https://www.youtube.com/', true),
      );
      assert.equal(unsubPurgeRes.ok, false, 'Purge must be rejected when window is not stage-subscribed');

      // 3. [LOW-1] youtube-content.js 5s yt-navigate-start recovery timeout, pagehide removal in destroy(), and consistent video_switched videoId
      const ytSrc = fs.readFileSync(path.join(__dirname, 'youtube-content.js'), 'utf8');
      const ytSandbox = {
        Uint8Array, Uint8ClampedArray, Float32Array, WeakMap, Set, Map, Array, Object, Math, Number, String, Boolean, JSON, Date, Promise, URLSearchParams,
        btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
        Buffer,
        setTimeout, clearTimeout, setInterval, clearInterval,
        __KeyleafDisableAutoMount: true,
      };
      ytSandbox.globalThis = ytSandbox;
      vm.runInNewContext(stageSrc, ytSandbox);
      vm.runInNewContext(ytSrc, ytSandbox);
      const yt = ytSandbox.__KeyleafYouTubeInternals;

      const winListeners = new Map();
      const removedWinListeners = [];
      const ytTimeouts = [];
      const ytPortMsgs = [];
      const ytDoc = createFakeElement('body', {}, []);
      ytDoc.title = 'Nav Test - YouTube';
      ytDoc.hidden = false;
      ytDoc.addEventListener = () => {};
      ytDoc.removeEventListener = () => {};
      const ytWin = {
        innerWidth: 1280, innerHeight: 720,
        location: { protocol: 'https:', hostname: 'www.youtube.com', pathname: '/watch', search: '?v=vidFirst111' },
        getComputedStyle: () => ({ objectFit: 'contain', transform: 'none' }),
        addEventListener: (name, fn) => winListeners.set(name, fn),
        removeEventListener: (name, fn) => removedWinListeners.push([name, fn]),
      };
      const ytComp = yt.startYouTubeCompanion({
        doc: ytDoc,
        win: ytWin,
        chromeApi: {
          runtime: {
            id: 'keyleaf-ext',
            onMessage: { addListener() {}, removeListener() {} },
            sendMessage: (msg, cb) => cb?.({ ok: true, stageCaptureEnabled: true }),
            connect: () => ({ postMessage: (m) => ytPortMsgs.push(m), disconnect() {}, onDisconnect: { addListener() {} } }),
          },
        },
        stageCaptureApi: ytSandbox.__KeyleafStageCapture,
        setTimeout: (cb, delay) => { const t = { cb, delay, cancelled: false }; ytTimeouts.push(t); return t; },
        clearTimeout: (t) => { if (t) t.cancelled = true; },
        setInterval: () => 1, clearInterval: () => {},
      });
      // Cancelled navigation: yt-navigate-start without finish recovers cleanly after 5000ms
      ytComp.onNavigateStart();
      assert.equal(ytComp.getState().stage.suppressed, true);
      const recoveryTimer = ytTimeouts.find((t) => !t.cancelled && t.delay === 5000);
      assert.ok(recoveryTimer, 'Expected 5000ms navigation suppression recovery timeout');
      recoveryTimer.cb();
      assert.equal(ytComp.getState().stage.suppressed, false, 'Cancelled yt-navigate-start must recover after 5s');

      // Video switch purge carries the NEW videoId matching background.js
      ytWin.location.search = '?v=vidSecond22';
      ytComp.onNavigateFinish();
      const switchedPurge = ytPortMsgs.filter((m) => m.type === 'MEET_STAGE_PURGE').at(-1);
      assert.equal(switchedPurge?.purge?.reason, 'video_switched');
      assert.equal(switchedPurge?.purge?.videoId, 'vidSecond22', 'video_switched purge must report the new videoId');

      // destroy() removes exact pagehide listener
      const registeredPageHide = winListeners.get('pagehide');
      assert.equal(typeof registeredPageHide, 'function');
      ytComp.destroy();
      assert.ok(
        removedWinListeners.some(([name, fn]) => name === 'pagehide' && fn === registeredPageHide),
        'destroy() must remove window pagehide listener',
      );

      // 4. [LOW-3] Fallback Base64 decoder (without globalThis.atob) + YouTube XSS .textContent safety in sidepanel.js
      const spNoAtobSandbox = {
        URL, AbortController, Date, Uint8Array, ArrayBuffer, Object,
        __KeyleafDisableAutoMount: true,
      };
      spNoAtobSandbox.globalThis = spNoAtobSandbox;
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'workspace-config.js'), 'utf8'), spNoAtobSandbox);
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'sidepanel.js'), 'utf8'), spNoAtobSandbox);
      const decodeFallback = spNoAtobSandbox.__KeyleafSidePanelInternals.decodeBase64ToArrayBuffer;

      const okBuf = decodeFallback(Buffer.from('Hello Keyleaf!').toString('base64'));
      assert.ok(okBuf instanceof spNoAtobSandbox.ArrayBuffer);
      assert.equal(Buffer.from(new Uint8Array(okBuf)).toString('utf8'), 'Hello Keyleaf!');
      for (const badB64 of ['QU=B', 'AB=C', '====', 'QU==QU==', 'QU@B', 'QUJ', '']) {
        assert.equal(decodeFallback(badB64), null, `Fallback decoder must reject invalid Base64: ${JSON.stringify(badB64)}`);
      }

      // XSS payload on YouTube callTitle & captions stays strictly plain text via .textContent (never innerHTML)
      let xssReceive;
      const xssNodes = new Map();
      let innerHtmlSetCount = 0;
      function xssEl() {
        const children = [];
        const attrs = new Map();
        const node = {
          children, dataset: {}, hidden: false, disabled: false, value: '', textContent: '',
          set innerHTML(_v) { innerHtmlSetCount += 1; },
          setAttribute: (k, v) => attrs.set(k, v),
          removeAttribute: (k) => attrs.delete(k),
          getAttribute: (k) => attrs.get(k),
          addEventListener() {},
          append: (...items) => children.push(...items),
          appendChild: (c) => children.push(c),
          querySelector: (sel) => {
            const role = sel.match(/data-role="([^"]+)"/)?.[1];
            const search = (list) => {
              for (const child of list) {
                if (child?.dataset?.role === role) return child;
                const nested = child?.children ? search(child.children) : null;
                if (nested) return nested;
              }
              return null;
            };
            return search(children);
          },
        };
        return node;
      }
      const getXssNode = (id) => { if (!xssNodes.has(id)) xssNodes.set(id, xssEl()); return xssNodes.get(id); };
      const xssSandbox = {
        URL, AbortController, Date, Uint8Array, ArrayBuffer, Object,
        setTimeout: () => 1, clearTimeout() {}, setInterval() {},
        document: { documentElement: xssEl(), getElementById: getXssNode, createElement: xssEl },
        window: { matchMedia: () => ({ matches: false }) },
        chrome: {
          windows: { getCurrent: async () => ({ id: 7 }) },
          storage: { local: { get: async () => ({}), set: async () => {} }, sync: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
          runtime: {
            id: 'keyleaf',
            getURL: (f) => extUrl + f,
            connect: () => ({ onMessage: { addListener: (fn) => { xssReceive = fn; } }, onDisconnect: { addListener() {} }, postMessage() {} }),
            sendMessage: async () => ({ ok: true, preferences: { url: 'http://127.0.0.1:5173/', captionsOnly: true }, approvedAddress: null }),
          },
        },
      };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'workspace-config.js'), 'utf8'), xssSandbox);
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'sidepanel.js'), 'utf8'), xssSandbox);
      await new Promise((r) => setImmediate(r));
      const xssTitle = '<img src=x onerror=alert(1)>';
      const xssCaption = '<script>alert("xss")</script>';
      xssReceive({
        type: 'MEET_STATUS_SYNC',
        callStatus: { windowId: 7, provider: 'youtube', inCall: true, callCode: 'AbCdEf12345', callTitle: xssTitle },
      });
      xssReceive({
        type: 'MEET_CAPTION_LINE',
        callStatus: { windowId: 7, provider: 'youtube', inCall: true, callCode: 'AbCdEf12345', callTitle: xssTitle },
        line: { lineId: 'yt-xss-1', speaker: '<b>Host</b>', text: xssCaption, timestampMs: Date.now() },
      });
      assert.equal(getXssNode('vn-call-badge').textContent, `YouTube · ${xssTitle}`);
      assert.equal(getXssNode('vn-captions-list').children[0].querySelector('[data-role="text"]').textContent, xssCaption);
      assert.equal(innerHtmlSetCount, 0, 'sidepanel.js must NEVER write to innerHTML');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  await runTest('tabs.onUpdated emits MEET_STAGE_PURGE before ending call on YouTube loading+url navigations', async () => {
    const extUrl = 'chrome-extension://keyleaf-test/';
    const panelSender = { url: extUrl + 'sidepanel.html' };
    const ytSender = (tabId, windowId, url = 'https://www.youtube.com/watch?v=OldVid11111') => ({
      frameId: 0,
      url,
      tab: { id: tabId, windowId, active: true },
    });
    const ev = (capture) => ({ addListener(fn) { capture?.(fn); } });

    let onMessage;
    let onConnect;
    let onTabUpdated;
    const broadcasts = [];
    const chromeApi = {
      runtime: {
        getURL: (file) => extUrl + file,
        onInstalled: ev(),
        onStartup: ev(),
        onMessage: ev((fn) => { onMessage = fn; }),
        onConnect: ev((fn) => { onConnect = fn; }),
      },
      sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        insertCSS: async () => {},
        executeScript: async () => {},
      },
      storage: {
        local: { setAccessLevel: async () => {}, get: async () => ({}), set: async () => {}, remove: async () => {} },
        sync: { setAccessLevel: async () => {}, get: async () => ({}), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
        onChanged: ev(),
      },
      tabs: {
        query: async () => [],
        sendMessage: async () => {},
        onRemoved: ev(),
        onDetached: ev(),
        onAttached: ev(),
        onActivated: ev(),
        onUpdated: ev((fn) => { onTabUpdated = fn; }),
      },
      windows: { onRemoved: ev() },
    };

    const sandbox = { URL, Date, Math, Set, Map, Array, Object, Promise, Number, String, Boolean, JSON };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'workspace-config.js'), 'utf8'), sandbox);
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), sandbox);
    sandbox.__KeyleafCreateBackgroundController(chromeApi).install();

    const callMsg = (msg, sender) => new Promise((resolve) => {
      if (onMessage(msg, sender, resolve) !== true) resolve(null);
    });

    let panelMsg;
    onConnect({
      name: 'keyleaf-meeting-panel',
      sender: panelSender,
      onMessage: ev((fn) => { panelMsg = fn; }),
      onDisconnect: ev(),
      postMessage: (msg) => broadcasts.push(structuredClone(msg)),
    });
    panelMsg({ windowId: 12 });
    await new Promise((r) => setImmediate(r));

    // Case 1: Active YouTube watch tab navigates via full-page load to YouTube home ({ status: 'loading', url })
    await callMsg(
      { type: 'MEET_CALL_STATUS', inCall: true, provider: 'youtube', callCode: 'OldVid11111', presenting: true, stageSource: 'video' },
      ytSender(77, 12),
    );
    broadcasts.length = 0;

    onTabUpdated(77, { status: 'loading', url: 'https://www.youtube.com/' }, { id: 77, windowId: 12 });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const purgeIdx1 = broadcasts.findIndex((m) => m.type === 'MEET_STAGE_PURGE');
    const endSyncEvents1 = broadcasts.filter((m) => m.type === 'MEET_STATUS_SYNC' && m.callStatus?.inCall === false);
    const endIdx1 = broadcasts.findIndex((m) => m.type === 'MEET_STATUS_SYNC' && m.callStatus?.inCall === false);
    assert.ok(purgeIdx1 >= 0, 'MEET_STAGE_PURGE must be emitted on loading+url leave from YouTube watch');
    assert.equal(broadcasts[purgeIdx1].purge.reason, 'session_ended');
    assert.equal(endSyncEvents1.length, 1, 'endMeetingSync must emit inCall:false once without duplicate status syncs');
    assert.ok(purgeIdx1 < endIdx1, 'MEET_STAGE_PURGE must precede inCall:false status sync');

    // Case 2: Active YouTube watch tab navigates via full-page load to a DIFFERENT video ({ status: 'loading', url: ...?v=NewVid99999 })
    await callMsg(
      { type: 'MEET_CALL_STATUS', inCall: true, provider: 'youtube', callCode: 'OldVid11111', presenting: true, stageSource: 'video' },
      ytSender(77, 12),
    );
    broadcasts.length = 0;

    onTabUpdated(77, { status: 'loading', url: 'https://www.youtube.com/watch?v=NewVid99999' }, { id: 77, windowId: 12 });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const purgeIdx2 = broadcasts.findIndex((m) => m.type === 'MEET_STAGE_PURGE');
    const endIdx2 = broadcasts.findIndex((m) => m.type === 'MEET_STATUS_SYNC' && m.callStatus?.inCall === false);
    assert.ok(purgeIdx2 >= 0, 'MEET_STAGE_PURGE must be emitted on loading+url switch to a new YouTube video');
    assert.equal(broadcasts[purgeIdx2].purge.reason, 'video_switched');
    assert.equal(broadcasts[purgeIdx2].purge.videoId, 'NewVid99999');
    assert.ok(endIdx2 > purgeIdx2, 'inCall:false must follow MEET_STAGE_PURGE on full-page reload');
  });

  console.log(`\nAll ${passed} extension verification checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
