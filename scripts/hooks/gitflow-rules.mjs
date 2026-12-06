// Shared Gitflow, Conventional Commit, and security hygiene patterns.
// Single source of truth consumed by scripts/verify.mjs, .githooks/, and .agents/hooks/.

export const PROTECTED_BRANCHES = new Set(['main', 'develop']);

export const ALLOWED_GITFLOW_BRANCH_REGEX =
  /^(main|develop|(feature|fix|bugfix|chore|docs|refactor|test|release|hotfix|backmerge|dependabot)\/[a-zA-Z0-9._/-]+)$/;

export const CONVENTIONAL_COMMIT_REGEX =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._/-]+\))?(!)?: .{3,}$/;

export const ALLOWED_AUTO_COMMIT_REGEX =
  /^(Merge\b|Revert\s+"|fixup!\s+|squash!\s+|amend!\s+)/;

export const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const VERSION_FILES = [
  { path: 'web-canvas/package.json', type: 'json', field: 'version' },
  { path: 'tests/e2e/package.json', type: 'json', field: 'version' },
  { path: 'chrome-extension/manifest.json', type: 'json', field: 'version' },
  { path: 'android-app/app/build.gradle.kts', type: 'gradle', field: 'versionName' },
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
  'web-canvas/src/bridge-client/types.ts',
  'android-app/core-model/',
];

export const MAX_ROOT_AGENTS_LINES = 220;
export const MAX_ROOT_AGENTS_BYTES = 14_000;
export const MAX_STAGED_FILE_BYTES = 5 * 1024 * 1024;
