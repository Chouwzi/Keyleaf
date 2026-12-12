// Shared Keyleaf Gitflow, Conventional Commit, version lockstep, and security hygiene patterns.
// Single source of truth consumed by scripts/verify.mjs, scripts/bump-version.mjs, .githooks/, and .agents/hooks/.

export const PROTECTED_BRANCHES = new Set(['main', 'develop']);

export const ALLOWED_GITFLOW_BRANCH_REGEX =
  /^(main|develop|(feature|fix|bugfix|chore|docs|refactor|test|release|hotfix|backmerge|dependabot)\/[a-zA-Z0-9._/-]+)$/;

export const CONVENTIONAL_COMMIT_REGEX =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._/-]+\))?(!)?: .{3,}$/;

export const ALLOWED_AUTO_COMMIT_REGEX =
  /^(Merge\b|Revert\s+"|fixup!\s+|squash!\s+|amend!\s+)/;

export const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const VERSION_FILES = [
  { path: 'contracts/manifest.json', type: 'json', field: 'version' },
  { path: 'web-canvas/package.json', type: 'json', field: 'version' },
  { path: 'tests/e2e/package.json', type: 'json', field: 'version' },
  { path: 'chrome-extension/manifest.json', type: 'json', field: 'version' },
  { path: 'android-app/app/build.gradle.kts', type: 'gradle', field: 'versionName' },
  { path: 'desktop-app/Cargo.toml', type: 'toml', field: 'version', section: 'workspace.package' },
  { path: 'apple-app/Config/Version.xcconfig', type: 'xcconfig', field: 'MARKETING_VERSION' },
  { path: 'cloud-backbone/package.json', type: 'json', field: 'version' },
];

export const FORBIDDEN_COMMITTED_FILE_PATTERNS = [
  /(^|\/)\.env($|\.(?!example$))/i,
  /(^|\/)local\.properties$/i,
  /\.(keystore|jks|p12|pfx)$/i,
  /(^|\/)id_rsa(\.pub)?$/i,
];

export const SECRET_PATTERNS = [
  { name: 'Google API key', regex: /AIza[0-9A-Za-z\-_]{35}/ },
  { name: 'GitHub PAT', regex: /gh[pousr]_[A-Za-z0-9_]{30,}/ },
  { name: 'AWS Access Key', regex: /AKIA[0-9A-Z]{16}/ },
  { name: 'Private Key block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'OpenAI/Anthropic-style sk key', regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{28,}\b/ },
];

export const CONFLICT_MARKER_REGEX = /^(<{7}\s|={7}$|>{7}\s)/m;

export const HOT_CONTRACT_FILES = [
  'contracts/',
  'web-canvas/src/bridge-client/types.ts',
  'android-app/core-model/',
];

export const MAX_ROOT_AGENTS_LINES = 220;
export const MAX_ROOT_AGENTS_BYTES = 14_000;
export const MAX_STAGED_FILE_BYTES = 5 * 1024 * 1024;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findTomlVersionLineIndex(lines, field = 'version', targetSection = null) {
  let currentSection = '';
  const allowedSections = targetSection
    ? new Set([targetSection])
    : new Set(['', 'package', 'workspace.package']);
  const fieldRegex = new RegExp(`^(\\s*${escapeRegex(field)}\\s*=\\s*")([^"]+)(".*)$`);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      continue;
    }
    if (!allowedSections.has(currentSection)) continue;
    const m = raw.match(fieldRegex);
    if (m) {
      return { index: i, match: m };
    }
  }
  return null;
}

function findXcconfigKeyLineIndex(lines, key) {
  const keyRegex = new RegExp(`^(\\s*${escapeRegex(key)}\\s*=\\s*)([^\\r\\n/]*?)(\\s*(?:\\/\\/.*)?)$`);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    const m = raw.match(keyRegex);
    if (m) {
      return { index: i, match: m };
    }
  }
  return null;
}

export function readVersionFromContent(content, spec) {
  const field = spec.field ?? (spec.type === 'xcconfig' ? 'MARKETING_VERSION' : 'version');

  if (spec.type === 'json') {
    try {
      const parsed = JSON.parse(content);
      return { version: typeof parsed[field] === 'string' ? parsed[field] : null, error: null };
    } catch (err) {
      return { version: null, error: `Invalid JSON: ${err.message}` };
    }
  }

  if (spec.type === 'gradle') {
    const m = content.match(/versionName\s*=\s*"([^"]+)"/);
    return { version: m ? m[1] : null, error: m ? null : 'versionName not found' };
  }

  if (spec.type === 'toml') {
    const lines = content.split(/\r?\n/);
    const found = findTomlVersionLineIndex(lines, field, spec.section ?? null);
    return found
      ? { version: found.match[2], error: null }
      : { version: null, error: `TOML ${field} not found in [package]/[workspace.package]` };
  }

  if (spec.type === 'xcconfig') {
    const lines = content.split(/\r?\n/);
    const found = findXcconfigKeyLineIndex(lines, field);
    if (!found) {
      return { version: null, error: `xcconfig ${field} not found` };
    }
    const cleaned = found.match[2].trim().replace(/^"(.*)"$/, '$1');
    return cleaned
      ? { version: cleaned, error: null }
      : { version: null, error: `xcconfig ${field} is empty` };
  }

  return { version: null, error: `Unsupported version file type "${spec.type}"` };
}

export function updateVersionInContent(content, spec, nextVersion) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const field = spec.field ?? (spec.type === 'xcconfig' ? 'MARKETING_VERSION' : 'version');

  if (spec.type === 'json') {
    const parsed = JSON.parse(content);
    const prev = parsed[field];
    const replaced = content.replace(
      new RegExp(`("${escapeRegex(field)}"\\s*:\\s*")([^"]+)(")`),
      `$1${nextVersion}$3`,
    );
    if (replaced === content && prev !== nextVersion) {
      throw new Error(`Could not update ${field} in ${spec.path ?? 'json'}`);
    }
    const updated = replaced.endsWith(eol) ? replaced : replaced + eol;
    return { updated, summary: `${spec.path ?? 'json'}: ${prev} -> ${nextVersion}` };
  }

  if (spec.type === 'gradle') {
    const nameMatch = content.match(/versionName\s*=\s*"([^"]+)"/);
    const codeMatch = content.match(/versionCode\s*=\s*(\d+)/);
    if (!nameMatch || !codeMatch) {
      throw new Error(`Could not find versionName/versionCode in ${spec.path ?? 'gradle'}`);
    }
    const prevName = nameMatch[1];
    const prevCode = Number.parseInt(codeMatch[1], 10);
    const nextCode = prevName === nextVersion ? prevCode : prevCode + 1;
    const updated = content
      .replace(/versionName\s*=\s*"[^"]+"/, `versionName = "${nextVersion}"`)
      .replace(/versionCode\s*=\s*\d+/, `versionCode = ${nextCode}`);
    return {
      updated,
      summary: `${spec.path ?? 'gradle'}: ${prevName} (code ${prevCode}) -> ${nextVersion} (code ${nextCode})`,
    };
  }

  if (spec.type === 'toml') {
    const lines = content.split(/\r?\n/);
    const found = findTomlVersionLineIndex(lines, field, spec.section ?? null);
    if (!found) {
      throw new Error(`Could not find TOML ${field} in ${spec.path ?? 'toml'}`);
    }
    const prev = found.match[2];
    lines[found.index] = `${found.match[1]}${nextVersion}${found.match[3]}`;
    return {
      updated: lines.join(eol),
      summary: `${spec.path ?? 'toml'}: ${prev} -> ${nextVersion}`,
    };
  }

  if (spec.type === 'xcconfig') {
    const lines = content.split(/\r?\n/);
    const found = findXcconfigKeyLineIndex(lines, field);
    if (!found) {
      throw new Error(`Could not find xcconfig ${field} in ${spec.path ?? 'xcconfig'}`);
    }
    const rawVal = found.match[2].trim();
    const isQuoted = rawVal.startsWith('"') && rawVal.endsWith('"');
    const prev = rawVal.replace(/^"(.*)"$/, '$1');
    const formattedNext = isQuoted ? `"${nextVersion}"` : nextVersion;
    lines[found.index] = `${found.match[1]}${formattedNext}${found.match[3]}`;

    let buildSummary = '';
    const buildFound = findXcconfigKeyLineIndex(lines, 'CURRENT_PROJECT_VERSION');
    if (buildFound) {
      const prevBuildRaw = buildFound.match[2].trim();
      if (/^\d+$/.test(prevBuildRaw)) {
        const prevBuild = Number.parseInt(prevBuildRaw, 10);
        const nextBuild = prev === nextVersion ? prevBuild : prevBuild + 1;
        lines[buildFound.index] = `${buildFound.match[1]}${nextBuild}${buildFound.match[3]}`;
        buildSummary = ` (build ${prevBuild} -> ${nextBuild})`;
      }
    }

    return {
      updated: lines.join(eol),
      summary: `${spec.path ?? 'xcconfig'}: ${prev} -> ${nextVersion}${buildSummary}`,
    };
  }

  throw new Error(`Unsupported version file type "${spec.type}"`);
}
