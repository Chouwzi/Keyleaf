import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  KOTLIN_MESSAGE_TYPES,
  WEB_MESSAGE_TYPES,
  isBridgeEnvelope,
  isWebMessageType,
  parseKotlinMessage,
} from '../../../web-canvas/src/bridge-client/types';
import { readE2eConfig } from './env';
import { findEmojiMatches, findJargonViolations } from './ui-audit';

export interface GradleCommandSpec {
  command: string;
  args: string[];
  usesShellWrapper: boolean;
  windowsVerbatimArguments?: boolean;
}

export interface GradleRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  daemonStopped: boolean;
}

export interface BridgeParityReport {
  ok: boolean;
  mismatches: string[];
  checkedCounts: {
    kotlinToWeb: number;
    webToKotlin: number;
    blockTypes: number;
    blockStatuses: number;
    calloutKinds: number;
    blockDeltaVariants: number;
    sanitizedMutations: number;
    modelsChecked: number;
    hostLinkValidFrames?: number;
    hostLinkInvalidFrames?: number;
  };
}

export interface AndroidUxScanReport {
  ok: boolean;
  scannedFiles: string[];
  violations: Array<{
    file: string;
    line: number;
    rule: 'UX-1' | 'UX-2';
    token: string;
    snippet: string;
  }>;
}

export interface ApkInspectionResult {
  apkPath: string;
  exists: boolean;
  totalEntries: number;
  hasWebAssetsIndex: boolean;
  webAssetEntries: number;
  hasSileroVad: boolean;
  sileroVadSize: number;
  arm64NativeLibs: string[];
  manifestStrings: string[];
  missingManifestPermissions: string[];
}

const GLOBAL_GRADLE_LOCK_PATH = path.join(os.tmpdir(), 'keyleaf-e2e-gradle-global.lock');
const GLOBAL_GRADLE_RECLAIM_PATH = path.join(
  os.tmpdir(),
  'keyleaf-e2e-gradle-global.reclaim',
);
const GLOBAL_LOCK_STALE_MS = 6 * 60_000;
const GLOBAL_LOCK_WAIT_MS = 10 * 60_000;
const GLOBAL_LOCK_POLL_MS = 150;

let gradleQueue: Promise<unknown> = Promise.resolve();
const gradleLockContext = new AsyncLocalStorage<boolean>();

interface GlobalLockRecord {
  pid?: number;
  token?: string;
  createdAt?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isGlobalLockStale(lockPath: string): { stale: boolean; snapshotRaw?: string } {
  let stat: fs.Stats;
  let raw: string;
  try {
    stat = fs.statSync(lockPath);
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch {
    return { stale: false };
  }

  const ageMs = Date.now() - stat.mtimeMs;
  if (!raw.trim()) {
    return { stale: ageMs > 5_000, snapshotRaw: raw };
  }

  try {
    const parsed = JSON.parse(raw) as GlobalLockRecord;
    const pidAlive = typeof parsed.pid === 'number' ? isPidAlive(parsed.pid) : true;
    const createdAgeMs =
      typeof parsed.createdAt === 'number' ? Date.now() - parsed.createdAt : ageMs;
    if (!pidAlive && ageMs > 1_000) {
      return { stale: true, snapshotRaw: raw };
    }
    if (ageMs > GLOBAL_LOCK_STALE_MS && createdAgeMs > GLOBAL_LOCK_STALE_MS) {
      return { stale: true, snapshotRaw: raw };
    }
    return { stale: false };
  } catch {
    return { stale: ageMs > 5_000, snapshotRaw: raw };
  }
}

async function acquireGlobalGradleLock(): Promise<string> {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const deadline = Date.now() + GLOBAL_LOCK_WAIT_MS;

  while (true) {
    try {
      const fd = fs.openSync(GLOBAL_GRADLE_LOCK_PATH, 'wx');
      try {
        const record: GlobalLockRecord = {
          pid: process.pid,
          token,
          createdAt: Date.now(),
        };
        fs.writeFileSync(fd, JSON.stringify(record), 'utf8');
      } catch (writeErr) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
        try {
          fs.rmSync(GLOBAL_GRADLE_LOCK_PATH, { force: true });
        } catch {
          // ignore cleanup error
        }
        throw writeErr;
      }
      fs.closeSync(fd);
      return token;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }

      const staleCheck = isGlobalLockStale(GLOBAL_GRADLE_LOCK_PATH);
      if (staleCheck.stale) {
        try {
          const reclaimFd = fs.openSync(GLOBAL_GRADLE_RECLAIM_PATH, 'wx');
          fs.closeSync(reclaimFd);
          try {
            const recheck = isGlobalLockStale(GLOBAL_GRADLE_LOCK_PATH);
            if (recheck.stale && recheck.snapshotRaw === staleCheck.snapshotRaw) {
              fs.rmSync(GLOBAL_GRADLE_LOCK_PATH, { force: true });
            }
          } finally {
            fs.rmSync(GLOBAL_GRADLE_RECLAIM_PATH, { force: true });
          }
        } catch {
          try {
            const rStat = fs.statSync(GLOBAL_GRADLE_RECLAIM_PATH);
            if (Date.now() - rStat.mtimeMs > 5_000) {
              fs.rmSync(GLOBAL_GRADLE_RECLAIM_PATH, { force: true });
            }
          } catch {
            // Reclaim guard already released
          }
          await sleep(50);
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting ${GLOBAL_LOCK_WAIT_MS}ms for cross-process Gradle lock at ${GLOBAL_GRADLE_LOCK_PATH}`,
        );
      }
      await sleep(GLOBAL_LOCK_POLL_MS);
    }
  }
}

function releaseGlobalGradleLock(token: string): void {
  try {
    const raw = fs.readFileSync(GLOBAL_GRADLE_LOCK_PATH, 'utf8');
    const parsed = JSON.parse(raw) as GlobalLockRecord;
    if (parsed.token === token) {
      fs.rmSync(GLOBAL_GRADLE_LOCK_PATH, { force: true });
    }
  } catch {
    // Lock file already reclaimed or deleted
  }
}

async function withGlobalGradleLock<T>(fn: () => Promise<T>): Promise<T> {
  if (gradleLockContext.getStore() === true) {
    return await fn();
  }

  const runWithLock = async (): Promise<T> => {
    const token = await acquireGlobalGradleLock();
    try {
      return await gradleLockContext.run(true, fn);
    } finally {
      releaseGlobalGradleLock(token);
    }
  };

  const next = gradleQueue.then(runWithLock, runWithLock);
  gradleQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const FORBIDDEN_PATH_CHARS = /[\r\n\0\u2018\u2019\u201A\u201B&|<>^%!"`;]/;
const FORBIDDEN_TASK_CHARS = /[\r\n\0\u2018\u2019\u201A\u201B&|<>^%!"'`;$()[\]{}]/;

function assertSafeGradlePath(label: string, value: string): void {
  if (!value || !value.trim()) {
    throw new Error(`Invalid empty ${label} for Gradle invocation`);
  }
  if (FORBIDDEN_PATH_CHARS.test(value)) {
    throw new Error(`Unsafe shell or control character in ${label}: "${value}"`);
  }
}

function assertSafeGradleTask(task: string): void {
  if (!task || !task.trim()) {
    throw new Error('Invalid empty Gradle task/flag argument');
  }
  if (FORBIDDEN_TASK_CHARS.test(task)) {
    throw new Error(`Unsafe shell or control character in Gradle argument: "${task}"`);
  }
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
}

export function resolveGradleCommand(options: {
  androidRoot: string;
  tasks: string[];
  platform?: NodeJS.Platform;
  envSetupPath?: string | null;
}): GradleCommandSpec {
  const platform = options.platform ?? process.platform;
  const androidRoot = options.androidRoot;
  const tasks = [...options.tasks];

  assertSafeGradlePath('androidRoot', androidRoot);
  for (const task of tasks) {
    assertSafeGradleTask(task);
  }

  if (platform === 'win32') {
    const defaultEnvSetup = path.resolve(androidRoot, '../scripts/env-setup.ps1');
    const envSetup =
      options.envSetupPath !== undefined
        ? options.envSetupPath
        : fs.existsSync(defaultEnvSetup)
          ? defaultEnvSetup
          : null;

    if (envSetup) {
      assertSafeGradlePath('envSetupPath', envSetup);
      const quotedTasks = tasks.map(psSingleQuote).join(' ');
      return {
        command: 'pwsh',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `. ${psSingleQuote(envSetup)} | Out-Null; & '.\\gradlew.bat' ${quotedTasks}`,
        ],
        usesShellWrapper: true,
      };
    }

    const batPath = path.win32.join(androidRoot, 'gradlew.bat');
    const quotedTaskArgs = tasks.map((t) => `"${t}"`).join(' ');
    const verbatimCmd = quotedTaskArgs ? `""${batPath}" ${quotedTaskArgs}"` : `""${batPath}""`;
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', verbatimCmd],
      usesShellWrapper: true,
      windowsVerbatimArguments: true,
    };
  }

  return {
    command: path.posix.join(androidRoot.replace(/\\/g, '/'), 'gradlew'),
    args: tasks,
    usesShellWrapper: false,
  };
}

function spawnGradleSpec(
  spec: GradleCommandSpec,
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Gradle command "${spec.command}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

export function runGradleTask(
  tasks: string | string[],
  opts: { androidRoot?: string; timeoutMs?: number } = {},
): Promise<GradleRunResult> {
  const taskList = Array.isArray(tasks) ? tasks : [tasks];
  for (const t of taskList) {
    if (/(emulator|avdmanager|adb\s+emu)/i.test(t)) {
      throw new Error(`Forbidden emulator command in Gradle tasks: "${t}"`);
    }
  }

  return withGlobalGradleLock(async (): Promise<GradleRunResult> => {
    const cfg = readE2eConfig();
    const androidRoot = path.resolve(opts.androidRoot ?? cfg.androidRoot);
    const timeoutMs = opts.timeoutMs ?? 240_000;

    const runSpec = resolveGradleCommand({
      androidRoot,
      tasks: [...taskList, '--no-daemon', '--console=plain'],
    });
    const stopSpec = resolveGradleCommand({
      androidRoot,
      tasks: ['--stop'],
    });

    const started = Date.now();
    let exitCode = 1;
    let stdout = '';
    let stderr = '';
    let daemonStopped = false;

    try {
      const res = await spawnGradleSpec(runSpec, androidRoot, timeoutMs);
      exitCode = res.exitCode;
      stdout = res.stdout;
      stderr = res.stderr;
    } finally {
      try {
        const stopRes = await spawnGradleSpec(stopSpec, androidRoot, 60_000);
        daemonStopped = stopRes.exitCode === 0;
      } catch {
        daemonStopped = false;
      }
    }

    return {
      exitCode,
      stdout,
      stderr,
      durationMs: Date.now() - started,
      daemonStopped,
    };
  });
}

type JsonSchemaNode = Record<string, unknown>;

function resolveJsonPointer(doc: JsonSchemaNode, pointer: string): JsonSchemaNode | undefined {
  if (!pointer || pointer === '#') return doc;
  const parts = pointer.replace(/^#\/?/, '').split('/').filter(Boolean);
  let curr: unknown = doc;
  for (const part of parts) {
    if (
      typeof curr !== 'object' ||
      curr === null ||
      !Object.prototype.hasOwnProperty.call(curr, part)
    ) {
      return undefined;
    }
    curr = (curr as Record<string, unknown>)[part];
  }
  return typeof curr === 'object' && curr !== null ? (curr as JsonSchemaNode) : undefined;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expected === 'string') return typeof value === 'string';
  if (expected === 'boolean') return typeof value === 'boolean';
  return false;
}

function validateNodeAgainstSchema(
  value: unknown,
  schema: JsonSchemaNode,
  schemaMap: ReadonlyMap<string, JsonSchemaNode>,
  currentFile: string,
  instancePath: string,
  depth = 0,
): string[] {
  if (depth > 64) {
    return [`${instancePath}: maximum schema recursion depth exceeded`];
  }

  if (typeof schema.$ref === 'string') {
    const [refFilePart, refPointerPart] = schema.$ref.split('#');
    const targetFile = refFilePart ? path.basename(refFilePart) : currentFile;
    const targetDoc = schemaMap.get(targetFile);
    if (!targetDoc) {
      return [`${instancePath}: unresolved schema file "${targetFile}"`];
    }
    const targetNode = resolveJsonPointer(targetDoc, refPointerPart ? `#${refPointerPart}` : '#');
    if (!targetNode) {
      return [`${instancePath}: unresolved schema pointer "${schema.$ref}"`];
    }
    return validateNodeAgainstSchema(value, targetNode, schemaMap, targetFile, instancePath, depth + 1);
  }

  const errors: string[] = [];

  if ('const' in schema && value !== schema.const) {
    errors.push(`${instancePath}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${instancePath}: value ${JSON.stringify(value)} not in enum [${schema.enum.join(', ')}]`);
  }

  if (typeof schema.type === 'string') {
    if (!matchesJsonType(value, schema.type)) {
      errors.push(`${instancePath}: expected type "${schema.type}", got ${value === null ? 'null' : typeof value}`);
      return errors;
    }
  } else if (Array.isArray(schema.type)) {
    const allowed = schema.type as string[];
    if (!allowed.some((t) => matchesJsonType(value, t))) {
      errors.push(`${instancePath}: expected type in [${allowed.join('|')}], got ${value === null ? 'null' : typeof value}`);
      return errors;
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${instancePath}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${instancePath}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${instancePath}: value ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${instancePath}: value ${value} > maximum ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push(`${instancePath}: value ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    const itemSchema = schema.items as JsonSchemaNode;
    value.forEach((item, idx) => {
      errors.push(
        ...validateNodeAgainstSchema(item, itemSchema, schemaMap, currentFile, `${instancePath}[${idx}]`, depth + 1),
      );
    });
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required as string[]) {
        if (!Object.prototype.hasOwnProperty.call(obj, reqKey)) {
          errors.push(`${instancePath}: missing required property "${reqKey}"`);
        }
      }
    }
    const props = (schema.properties ?? {}) as Record<string, JsonSchemaNode>;
    for (const [k, v] of Object.entries(obj)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        errors.push(
          ...validateNodeAgainstSchema(v, props[k]!, schemaMap, currentFile, `${instancePath}.${k}`, depth + 1),
        );
      } else if (schema.additionalProperties === false) {
        errors.push(`${instancePath}: unexpected additional property "${k}"`);
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const variants = schema.oneOf as JsonSchemaNode[];
    let passCount = 0;
    for (const variant of variants) {
      const subErrs = validateNodeAgainstSchema(value, variant, schemaMap, currentFile, instancePath, depth + 1);
      if (subErrs.length === 0) passCount += 1;
    }
    if (passCount !== 1) {
      errors.push(`${instancePath}: expected exactly 1 matching oneOf variant, matched ${passCount}`);
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const variants = schema.anyOf as JsonSchemaNode[];
    const anyPassed = variants.some(
      (variant) =>
        validateNodeAgainstSchema(value, variant, schemaMap, currentFile, instancePath, depth + 1).length === 0,
    );
    if (!anyPassed) {
      errors.push(`${instancePath}: failed all anyOf variants`);
    }
  }

  return errors;
}

function loadSeamSchemaMap(contractsRoot: string): Map<string, JsonSchemaNode> {
  const seamDir = path.join(contractsRoot, 'seam');
  const files = [
    'host-link.schema.json',
    'notebook.schema.json',
    'capture.schema.json',
    'playback.schema.json',
    'vault.schema.json',
  ];
  const map = new Map<string, JsonSchemaNode>();
  for (const file of files) {
    const abs = path.join(seamDir, file);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing contract schema file: ${abs}`);
    }
    map.set(file, JSON.parse(fs.readFileSync(abs, 'utf8')) as JsonSchemaNode);
  }
  return map;
}

export function validateHostLinkFrame(
  frame: unknown,
  contractsRoot?: string,
): { ok: boolean; errors: string[] } {
  const cfg = readE2eConfig();
  const root = path.resolve(contractsRoot ?? path.resolve(cfg.appRoot, '../contracts'));
  const schemaMap = loadSeamSchemaMap(root);
  const hostLinkSchema = schemaMap.get('host-link.schema.json')!;
  const errors = validateNodeAgainstSchema(frame, hostLinkSchema, schemaMap, 'host-link.schema.json', '$');
  return { ok: errors.length === 0, errors };
}

function findBalancedParenEnd(text: string, openParenIdx: number): number {
  let depth = 0;
  let inString = false;
  let inTripleString = false;

  for (let i = openParenIdx; i < text.length; i++) {
    if (inTripleString) {
      if (text.startsWith('"""', i)) {
        inTripleString = false;
        i += 2;
      }
      continue;
    }

    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (text.startsWith('"""', i)) {
      inTripleString = true;
      i += 2;
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }

  return -1;
}

function compareSets(label: string, leftVals: readonly string[], rightVals: readonly string[], mismatches: string[]): void {
  const leftSet = new Set(leftVals);
  const rightSet = new Set(rightVals);
  for (const v of leftSet) {
    if (!rightSet.has(v)) mismatches.push(`${label}: missing in right -> "${v}"`);
  }
  for (const v of rightSet) {
    if (!leftSet.has(v)) mismatches.push(`${label}: missing in left -> "${v}"`);
  }
}

interface BridgeRoundtripVectors {
  schemaVersion: number;
  registries: {
    kotlinMessageTypes: string[];
    webMessageTypes: string[];
    blockTypes: string[];
    blockStatuses: string[];
    calloutKinds: string[];
    lectureStatuses: string[];
    captureStates: string[];
    appThemes: string[];
    exportModes: string[];
    blockDeltaVariants: string[];
    sanitizedMutationOps: string[];
    wireModels: string[];
  };
  kotlinToWeb: Array<{ id: string; payloadModel: string; envelope: { type: string; requestId?: string | null; payload: Record<string, unknown> } }>;
  webToKotlin: Array<{ id: string; envelope: { type: string; requestId?: string | null; payload: Record<string, unknown> } }>;
  sanitizedMutations: Array<Record<string, unknown>>;
  invalidKotlinToWeb: Array<{ id: string; reason: string; kotlinPayloadModel: string | null; envelope: Record<string, unknown> }>;
}

interface HostLinkV2Vectors {
  schemaVersion: number;
  validFrames: Array<{ id: string; frameType: string; domain: string; frame: unknown }>;
  invalidFrames: Array<{ id: string; reason: string; frame: unknown }>;
}

export async function verifyBridgeSchemaParity(
  opts: { androidRoot?: string; webCanvasRoot?: string; contractsRoot?: string } = {},
): Promise<BridgeParityReport> {
  const cfg = readE2eConfig();
  const androidRoot = path.resolve(opts.androidRoot ?? cfg.androidRoot);
  const webCanvasRoot = path.resolve(opts.webCanvasRoot ?? cfg.appRoot);
  const contractsRoot = path.resolve(opts.contractsRoot ?? path.resolve(webCanvasRoot, '../contracts'));

  const mismatches: string[] = [];

  // 1. Validate contracts/manifest.json & load domain schemas
  const manifestPath = path.join(contractsRoot, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing contracts manifest at ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    version: string;
    protocolVersion: number;
    frames: string[];
    domains: string[];
  };
  if (manifest.protocolVersion !== 2) {
    mismatches.push(`contracts/manifest.json protocolVersion expected 2, got ${manifest.protocolVersion}`);
  }
  compareSets(
    'HostLink frames',
    manifest.frames ?? [],
    ['intent_req', 'intent_res', 'state_patch', 'telemetry'],
    mismatches,
  );
  compareSets(
    'HostLink domains',
    manifest.domains ?? [],
    ['notebook', 'capture', 'playback', 'vault'],
    mismatches,
  );

  const schemaMap = loadSeamSchemaMap(contractsRoot);
  const notebookSchema = schemaMap.get('notebook.schema.json')!;
  const captureSchema = schemaMap.get('capture.schema.json')!;
  const vaultSchema = schemaMap.get('vault.schema.json')!;
  const hostLinkSchema = schemaMap.get('host-link.schema.json')!;

  // 2. Load canonical golden vectors (v1 bridge-roundtrip + v2 host-link)
  const bridgeVectors = JSON.parse(
    fs.readFileSync(path.join(contractsRoot, 'golden-vectors/bridge-roundtrip.json'), 'utf8'),
  ) as BridgeRoundtripVectors;
  const hostLinkVectors = JSON.parse(
    fs.readFileSync(path.join(contractsRoot, 'golden-vectors/host-link-v2.json'), 'utf8'),
  ) as HostLinkV2Vectors;

  // 3. Compare live TypeScript runtime registries against golden-vector registries (zero source scraping)
  compareSets(
    'BridgeMessageType(Kotlin->Web)',
    bridgeVectors.registries.kotlinMessageTypes,
    KOTLIN_MESSAGE_TYPES,
    mismatches,
  );
  compareSets(
    'BridgeMessageType(Web->Kotlin)',
    bridgeVectors.registries.webMessageTypes,
    WEB_MESSAGE_TYPES,
    mismatches,
  );

  // 4. Execute live TypeScript parseKotlinMessage round-trip against every golden vector
  const coveredKotlinTypes = new Set<string>();
  for (const vec of bridgeVectors.kotlinToWeb) {
    const parsed = parseKotlinMessage(JSON.stringify(vec.envelope));
    if (!parsed) {
      mismatches.push(`TS parseKotlinMessage rejected valid golden vector "${vec.id}"`);
      continue;
    }
    const roundTripped = JSON.stringify(parsed);
    const original = JSON.stringify(vec.envelope);
    if (roundTripped !== original) {
      mismatches.push(`TS round-trip mismatch for "${vec.id}"`);
    }
    coveredKotlinTypes.add(vec.envelope.type);
  }
  compareSets('Golden Kotlin->Web coverage', [...coveredKotlinTypes], KOTLIN_MESSAGE_TYPES, mismatches);

  for (const vec of bridgeVectors.webToKotlin) {
    if (!isBridgeEnvelope(vec.envelope) || !isWebMessageType(vec.envelope.type)) {
      mismatches.push(`Invalid Web->Kotlin golden vector "${vec.id}"`);
    }
    if (parseKotlinMessage(vec.envelope) !== null) {
      mismatches.push(`Web->Kotlin golden vector "${vec.id}" unexpectedly parsed as Kotlin->Web`);
    }
  }

  for (const invalid of bridgeVectors.invalidKotlinToWeb) {
    if (parseKotlinMessage(JSON.stringify(invalid.envelope)) !== null) {
      mismatches.push(`TS parseKotlinMessage failed to reject invalid vector "${invalid.id}"`);
    }
  }

  // 5. Cross-check domain JSON schemas against canonical registries and security/seam invariants
  const schemaEnum = (doc: JsonSchemaNode, defName: string): string[] => {
    const defs = (doc.$defs ?? {}) as Record<string, JsonSchemaNode>;
    const values = defs[defName]?.enum;
    return Array.isArray(values) ? (values as string[]) : [];
  };
  const schemaBlockDeltaVariants = (): string[] => {
    const defs = (notebookSchema.$defs ?? {}) as Record<string, JsonSchemaNode>;
    const oneOf = (defs.BlockDelta?.oneOf ?? []) as JsonSchemaNode[];
    return oneOf
      .map((variant) => ((variant.properties as Record<string, JsonSchemaNode> | undefined)?.type?.const as string) ?? '')
      .filter(Boolean);
  };

  const blockTypes = schemaEnum(notebookSchema, 'BlockType');
  const blockStatuses = schemaEnum(notebookSchema, 'BlockStatus');
  const calloutKinds = schemaEnum(notebookSchema, 'CalloutKind');
  const lectureStatuses = schemaEnum(notebookSchema, 'LectureStatus');
  const exportModes = schemaEnum(notebookSchema, 'ExportMode');
  const captureStates = schemaEnum(captureSchema, 'CaptureState');
  const appThemes = schemaEnum(vaultSchema, 'AppTheme');
  const blockDeltaVariants = schemaBlockDeltaVariants();

  compareSets('Schema BlockType', blockTypes, bridgeVectors.registries.blockTypes, mismatches);
  compareSets('Schema BlockStatus', blockStatuses, bridgeVectors.registries.blockStatuses, mismatches);
  compareSets('Schema CalloutKind', calloutKinds, bridgeVectors.registries.calloutKinds, mismatches);
  compareSets('Schema LectureStatus', lectureStatuses, bridgeVectors.registries.lectureStatuses, mismatches);
  compareSets('Schema ExportMode', exportModes, bridgeVectors.registries.exportModes, mismatches);
  compareSets('Schema AppTheme', appThemes, bridgeVectors.registries.appThemes, mismatches);
  compareSets('Schema BlockDelta', blockDeltaVariants, bridgeVectors.registries.blockDeltaVariants, mismatches);
  compareSets('Schema CaptureState (v2)', captureStates, ['IDLE', 'RECORDING', 'PAUSED', 'FINALIZING'], mismatches);

  const vaultDefs = (vaultSchema.$defs ?? {}) as Record<string, JsonSchemaNode>;
  const vaultProjProps = Object.keys((vaultDefs.VaultProjection?.properties ?? {}) as Record<string, unknown>);
  if (vaultProjProps.includes('apiKey') || vaultProjProps.includes('cfAccessClientSecret')) {
    mismatches.push('VaultProjection schema must never expose raw apiKey or cfAccessClientSecret');
  }
  const studioPrefProps = Object.keys((vaultDefs.StudioPreferences?.properties ?? {}) as Record<string, unknown>);
  compareSets(
    'StudioPreferences (8 fields)',
    studioPrefProps,
    [
      'summaryStyle',
      'customSummaryPrompt',
      'finalReviewDepth',
      'capturePace',
      'micSensitivity',
      'noiseSuppression',
      'autoRecordMeetings',
      'saveLocalAudioBackup',
    ],
    mismatches,
  );

  // 6. Validate all HostLink v2 valid & invalid golden frames against contracts/seam/*.schema.json
  for (const entry of hostLinkVectors.validFrames) {
    const errs = validateNodeAgainstSchema(entry.frame, hostLinkSchema, schemaMap, 'host-link.schema.json', '$');
    if (errs.length > 0) {
      mismatches.push(`HostLink v2 valid frame "${entry.id}" failed schema: ${errs.join('; ')}`);
    }
  }
  for (const entry of hostLinkVectors.invalidFrames) {
    const errs = validateNodeAgainstSchema(entry.frame, hostLinkSchema, schemaMap, 'host-link.schema.json', '$');
    if (errs.length === 0) {
      mismatches.push(`HostLink v2 invalid frame "${entry.id}" (${entry.reason}) unexpectedly passed schema`);
    }
  }

  // 7. Verify Kotlin :core-model SerializationContractTest consumes the same canonical bridge-roundtrip.json
  const kotlinTestPath = path.join(
    androidRoot,
    'core-model/src/test/kotlin/com/keyleaf/core/model/SerializationContractTest.kt',
  );
  if (!fs.existsSync(kotlinTestPath)) {
    mismatches.push(`Missing Kotlin contract test: ${kotlinTestPath}`);
  } else {
    const ktTestSrc = fs.readFileSync(kotlinTestPath, 'utf8');
    if (!ktTestSrc.includes('contracts/golden-vectors/bridge-roundtrip.json')) {
      mismatches.push('Kotlin SerializationContractTest.kt does not load contracts/golden-vectors/bridge-roundtrip.json');
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
    checkedCounts: {
      kotlinToWeb: KOTLIN_MESSAGE_TYPES.length,
      webToKotlin: WEB_MESSAGE_TYPES.length,
      blockTypes: blockTypes.length,
      blockStatuses: blockStatuses.length,
      calloutKinds: calloutKinds.length,
      blockDeltaVariants: blockDeltaVariants.length,
      sanitizedMutations: bridgeVectors.sanitizedMutations.length,
      modelsChecked: bridgeVectors.registries.wireModels.length,
      hostLinkValidFrames: hostLinkVectors.validFrames.length,
      hostLinkInvalidFrames: hostLinkVectors.invalidFrames.length,
    },
  };
}

function walkFilesByExt(dir: string, exts: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFilesByExt(full, exts));
    } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

function lineOfOffset(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

function maskXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
}

function maskKotlinComments(src: string): string {
  let out = '';
  let inString = false;
  let inTripleString = false;
  let inLineComment = false;
  let blockCommentDepth = 0;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    const next = i + 1 < src.length ? src[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      } else {
        out += ch === '\r' ? '\r' : ' ';
      }
      continue;
    }

    if (blockCommentDepth > 0) {
      if (ch === '/' && next === '*') {
        blockCommentDepth++;
        out += '  ';
        i++;
      } else if (ch === '*' && next === '/') {
        blockCommentDepth--;
        out += '  ';
        i++;
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (inTripleString) {
      if (src.startsWith('"""', i)) {
        inTripleString = false;
        out += '"""';
        i += 2;
      } else {
        out += ch;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[++i]!;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += '  ';
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      blockCommentDepth = 1;
      out += '  ';
      i++;
      continue;
    }

    if (src.startsWith('"""', i)) {
      inTripleString = true;
      out += '"""';
      i += 2;
      continue;
    }

    if (ch === '"') {
      inString = true;
    }
    out += ch;
  }

  return out;
}

export async function scanAndroidStringsForUx(
  opts: { androidRoot?: string } = {},
): Promise<AndroidUxScanReport> {
  const cfg = readE2eConfig();
  const androidRoot = path.resolve(opts.androidRoot ?? cfg.androidRoot);
  const appMain = path.join(androidRoot, 'app/src/main');
  const scannedFiles: string[] = [];
  const violations: AndroidUxScanReport['violations'] = [];
  const seenViolations = new Set<string>();

  const checkString = (file: string, line: number, text: string) => {
    for (const emoji of findEmojiMatches(text)) {
      const key = `${file}:${line}:UX-2:${emoji}`;
      if (seenViolations.has(key)) continue;
      seenViolations.add(key);
      violations.push({
        file,
        line,
        rule: 'UX-2',
        token: emoji,
        snippet: text.slice(0, 120),
      });
    }
    for (const term of findJargonViolations(text)) {
      const key = `${file}:${line}:UX-1:${term}`;
      if (seenViolations.has(key)) continue;
      seenViolations.add(key);
      violations.push({
        file,
        line,
        rule: 'UX-1',
        token: term,
        snippet: text.slice(0, 120),
      });
    }
  };

  // 1. Scan res/values*/strings.xml across multiline XML & nested inline tags
  const resDir = path.join(appMain, 'res');
  if (fs.existsSync(resDir)) {
    for (const xmlPath of walkFilesByExt(resDir, new Set(['.xml']))) {
      if (path.basename(xmlPath) !== 'strings.xml') continue;
      const rel = path.relative(androidRoot, xmlPath).replace(/\\/g, '/');
      scannedFiles.push(rel);
      const rawXml = fs.readFileSync(xmlPath, 'utf8');
      const maskedXml = maskXmlComments(rawXml);
      for (const m of maskedXml.matchAll(/<string\b[^>]*>([\s\S]*?)<\/string>/g)) {
        if (m[1] === undefined) continue;
        const cleaned = m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (cleaned) {
          checkString(rel, lineOfOffset(maskedXml, m.index ?? 0), cleaned);
        }
      }
    }
  }

  // 2. Scan Kotlin UI/notification strings in app/src/main/kotlin (full-file balanced parens)
  const ktDir = path.join(appMain, 'kotlin');
  const uiCallStartPattern =
    /\b(setContentTitle|setContentText|setSubText|setTicker|setTitle|setMessage|setPositiveButton|setNegativeButton|setNeutralButton|addAction|Toast\.makeText|NotificationChannel|getString)\s*\(/g;
  const ignoredLiteralPattern =
    /^(android\.permission\.|https?:|com\.keyleaf\.|keyleaf_|application\/|audio\/|text\/)/;
  const uiVarNamePattern =
    /(title|text|msg|message|label|body|subtitle|summary|description|prompt|banner|toast|status|error|warning|action|button|notification|dialog)/i;
  const nonUiConstPattern = /^(TAG|.*_(?:ID|KEY|ACTION|EXTRA|PREF|URL))$/;

  if (fs.existsSync(ktDir)) {
    for (const ktPath of walkFilesByExt(ktDir, new Set(['.kt']))) {
      const rel = path.relative(androidRoot, ktPath).replace(/\\/g, '/');
      scannedFiles.push(rel);
      const rawSrc = fs.readFileSync(ktPath, 'utf8');
      const src = maskKotlinComments(rawSrc);

      // Collect val/var string declarations in this file
      const varBindings = new Map<string, Array<{ value: string; line: number }>>();
      const varDeclPattern =
        /\b(?:val|var)\s+([A-Za-z0-9_]+)\s*(?::\s*String\??)?\s*=\s*(?:"""([\s\S]*?)"""|"([^"\\]*(?:\\.[^"\\]*)*)")/g;
      for (const vm of src.matchAll(varDeclPattern)) {
        const varName = vm[1] ?? '';
        const val = (vm[2] ?? vm[3] ?? '').trim();
        if (!varName || !val || ignoredLiteralPattern.test(val)) continue;
        const line = lineOfOffset(src, vm.index ?? 0);
        const list = varBindings.get(varName) ?? [];
        list.push({ value: val, line });
        varBindings.set(varName, list);

        if (uiVarNamePattern.test(varName) && !nonUiConstPattern.test(varName)) {
          checkString(rel, line, val);
        }
      }

      // Scan balanced-paren arguments of UI/notification/dialog/toast calls
      for (const callMatch of src.matchAll(uiCallStartPattern)) {
        const openParenIdx = (callMatch.index ?? 0) + callMatch[0].length - 1;
        const closeParenIdx = findBalancedParenEnd(src, openParenIdx);
        if (closeParenIdx === -1) continue;
        const args = src.slice(openParenIdx + 1, closeParenIdx);
        const argsStartOffset = openParenIdx + 1;

        for (const strMatch of args.matchAll(
          /"""([\s\S]*?)"""|"([^"\\]*(?:\\.[^"\\]*)*)"/g,
        )) {
          const val = (strMatch[1] ?? strMatch[2] ?? '').trim();
          if (val && !ignoredLiteralPattern.test(val)) {
            const absOffset = argsStartOffset + (strMatch.index ?? 0);
            checkString(rel, lineOfOffset(src, absOffset), val);
          }
        }

        // Also resolve any variable identifiers passed to UI calls
        for (const idMatch of args.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
          const idName = idMatch[1] ?? '';
          const bound = varBindings.get(idName);
          if (bound) {
            for (const entry of bound) {
              checkString(rel, entry.line, entry.value);
            }
          }
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    scannedFiles,
    violations,
  };
}

interface ZipEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  localHeaderOffset: number;
}

function parseZipCentralDirectory(buf: Buffer): ZipEntry[] {
  // Find End of Central Directory (0x06054b50) scanning backwards from EOF
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid APK/ZIP archive: End of Central Directory not found');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid Central Directory header at offset ${cursor}`);
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf
      .subarray(cursor + 46, cursor + 46 + fileNameLen)
      .toString('utf8');

    entries.push({
      name,
      compressedSize,
      uncompressedSize,
      compressionMethod,
      localHeaderOffset,
    });
    cursor += 46 + fileNameLen + extraLen + commentLen;
  }

  return entries;
}

function readZipEntryBytes(buf: Buffer, entry: ZipEntry): Buffer {
  const lh = entry.localHeaderOffset;
  if (buf.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`Invalid local file header for ${entry.name}`);
  }
  const fnLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + fnLen + extraLen;
  const raw = buf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.compressionMethod === 0) return raw;
  if (entry.compressionMethod === 8) return zlib.inflateRawSync(raw);
  throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.name}`);
}

function parseAxmlStringPool(axml: Buffer): string[] {
  // Android binary XML (AXML): chunk type 0x0003 (RES_XML_TYPE), followed by StringPool (0x0001)
  if (axml.length < 16 || axml.readUInt16LE(0) !== 0x0003) {
    return [];
  }
  const headerSize = axml.readUInt16LE(2);
  let offset = headerSize;
  while (offset + 8 <= axml.length) {
    const chunkType = axml.readUInt16LE(offset);
    const chunkSize = axml.readUInt32LE(offset + 4);
    if (chunkType === 0x0001 && offset + 28 <= axml.length) {
      const stringCount = axml.readUInt32LE(offset + 8);
      const flags = axml.readUInt32LE(offset + 16);
      const stringsStart = axml.readUInt32LE(offset + 20);
      const isUtf8 = (flags & (1 << 8)) !== 0;
      const offsetsBase = offset + 28;
      const poolBase = offset + stringsStart;
      const strings: string[] = [];

      for (let i = 0; i < stringCount; i++) {
        const strOff = axml.readUInt32LE(offsetsBase + i * 4);
        let p = poolBase + strOff;
        if (p >= axml.length) continue;

        if (isUtf8) {
          // UTF-16 length (1 or 2 bytes) + UTF-8 byte length (1 or 2 bytes)
          const u16Len = axml[p++] ?? 0;
          if ((u16Len & 0x80) !== 0) p++;
          let u8Len = axml[p++] ?? 0;
          if ((u8Len & 0x80) !== 0) {
            u8Len = ((u8Len & 0x7f) << 8) | (axml[p++] ?? 0);
          }
          strings.push(axml.subarray(p, p + u8Len).toString('utf8'));
        } else {
          let u16Len = axml.readUInt16LE(p);
          p += 2;
          if ((u16Len & 0x8000) !== 0) {
            u16Len = ((u16Len & 0x7fff) << 16) | axml.readUInt16LE(p);
            p += 2;
          }
          strings.push(axml.subarray(p, p + u16Len * 2).toString('utf16le'));
        }
      }
      return strings;
    }
    if (chunkSize <= 0) break;
    offset += chunkSize;
  }
  return [];
}

const REQUIRED_PERMISSIONS = [
  'android.permission.INTERNET',
  'android.permission.RECORD_AUDIO',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MICROPHONE',
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.POST_NOTIFICATIONS',
] as const;

export async function inspectApkArtifacts(
  opts: { androidRoot?: string; apkPath?: string } = {},
): Promise<ApkInspectionResult> {
  const cfg = readE2eConfig();
  const androidRoot = path.resolve(opts.androidRoot ?? cfg.androidRoot);
  const apkPath = path.resolve(
    opts.apkPath ?? path.join(androidRoot, 'app/build/outputs/apk/debug/app-debug.apk'),
  );

  if (!fs.existsSync(apkPath)) {
    return {
      apkPath,
      exists: false,
      totalEntries: 0,
      hasWebAssetsIndex: false,
      webAssetEntries: 0,
      hasSileroVad: false,
      sileroVadSize: 0,
      arm64NativeLibs: [],
      manifestStrings: [],
      missingManifestPermissions: [...REQUIRED_PERMISSIONS],
    };
  }

  const buf = fs.readFileSync(apkPath);
  const entries = parseZipCentralDirectory(buf);
  const indexEntry = entries.find((e) => e.name === 'assets/web/index.html');
  const webAssetEntries = entries.filter((e) => e.name.startsWith('assets/web/assets/')).length;
  const vadEntry = entries.find((e) => e.name === 'assets/silero_vad.onnx');
  const arm64NativeLibs = entries
    .filter((e) => e.name.startsWith('lib/arm64-v8a/') && e.name.endsWith('.so'))
    .map((e) => e.name);

  const manifestEntry = entries.find((e) => e.name === 'AndroidManifest.xml');
  const manifestStrings = manifestEntry
    ? parseAxmlStringPool(readZipEntryBytes(buf, manifestEntry))
    : [];
  const manifestSet = new Set(manifestStrings);
  const missingManifestPermissions = REQUIRED_PERMISSIONS.filter(
    (perm) => !manifestSet.has(perm),
  );

  return {
    apkPath,
    exists: true,
    totalEntries: entries.length,
    hasWebAssetsIndex: Boolean(indexEntry && indexEntry.uncompressedSize > 0),
    webAssetEntries,
    hasSileroVad: Boolean(vadEntry && vadEntry.uncompressedSize > 100_000),
    sileroVadSize: vadEntry?.uncompressedSize ?? 0,
    arm64NativeLibs,
    manifestStrings,
    missingManifestPermissions,
  };
}
