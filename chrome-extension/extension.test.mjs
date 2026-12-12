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
      'https://teams.cloud.microsoft/*', 'http://127.0.0.1:5173/*', 'http://localhost:5173/*',
    ]);

    assert.equal(manifest.background?.service_worker, 'background.js');
    assert.ok(fs.existsSync(path.join(__dirname, manifest.background.service_worker)));

    assert.equal(manifest.side_panel?.default_path, 'sidepanel.html');
    assert.ok(fs.existsSync(path.join(__dirname, manifest.side_panel.default_path)));

    assert.equal(manifest.content_scripts, undefined, 'Meeting content scripts must wait for protected storage');
    const scripts = JSON.parse(JSON.stringify(backgroundSandbox.__KeyleafMeetingScripts));
    const [meetCs, otherMeetings] = scripts;
    assert.ok(meetCs.matches.includes('https://meet.google.com/*'));
    assert.ok(meetCs.js.includes('meet-content.js'));
    assert.ok(meetCs.css.includes('meet-content.css'));
    assert.deepEqual(otherMeetings.js, ['meeting-captions.js']);
    assert.deepEqual(otherMeetings?.matches, [
      'https://*.zoom.us/wc/*', 'https://teams.microsoft.com/*', 'https://teams.live.com/*', 'https://teams.cloud.microsoft/*',
    ]);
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
    assert.deepEqual(activity, ['register', 'meet-content.css', 'meet-content.js', 'meeting-captions.js']);
    assert.equal(registrations.length, 2);
    assert.ok(registrations.every((script) => script.persistAcrossSessions === false && script.runAt === 'document_idle'));
    onStartup();
    await flush();
    assert.equal(activity.length, 4);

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
      'meet-content.js',
      'meeting-captions.js',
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
      'meet-content.js',
      'meeting-captions.js',
      'meet-content.css',
      'sidepanel.html',
      'sidepanel.css',
      'workspace-config.js',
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

  console.log(`\nAll ${passed} extension verification checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
