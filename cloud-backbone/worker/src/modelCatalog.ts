import type { SynthesisAction, SynthesisProvider } from './noteSynthesis';
import {
  CLOUD_BACKBONE_VERSION,
  CloudApiError,
  isValidModelId,
  maskSecretHint,
  VALID_MODEL_PROVIDERS,
  type AdminModelRecord,
  type ModelProvider,
  type ModelRole,
  type ModelTier,
  type PublicModelCatalogResponse,
  type PublicModelDescriptor,
  type VisualGroundingMode,
  type WorkerEnv,
} from './types';

export const DEFAULT_FAST_MODEL_ID = 'gemini-flash-lite-latest';
export const DEFAULT_DEEP_MODEL_ID = 'gemini-flash-lite-latest';
export const DEFAULT_VISION_GROUND_MODEL_ID = 'gemini-2.5-flash';

const VALID_TIERS: ReadonlySet<string> = new Set<ModelTier>(['fast', 'balanced', 'deep']);
const VALID_ROLES: ReadonlySet<string> = new Set<ModelRole>(['fast', 'deep']);

type SeedModelTuple = readonly [
  id: string,
  displayName: string,
  provider: ModelProvider,
  tier: ModelTier,
  roles: ModelRole[],
  enabled: boolean,
  supportsNativeOgg: boolean,
  supportsStreaming: boolean,
  priority: number,
  maxContextTokens: number,
  inputCostPer1mUsd: number,
  outputCostPer1mUsd: number,
  description: string,
  isDefaultFast: boolean,
  isDefaultDeep: boolean,
];

const DEFAULT_SEED_MODEL_TUPLES: readonly SeedModelTuple[] = [
  ['gemini-flash-lite-latest', 'Gemini Flash Lite', 'gemini', 'fast', ['fast', 'deep'], true, true, true, 10, 1_048_576, 0.1, 0.4, 'Fast everyday lecture note capture and structured summaries.', true, true],
  ['gemini-2.5-flash', 'Gemini 2.5 Flash', 'gemini', 'balanced', ['fast', 'deep'], false, true, true, 20, 1_048_576, 0.3, 2.5, 'Balanced reasoning and rich multi-section lecture synthesis.', false, false],
  ['gemini-2.5-pro', 'Gemini 2.5 Pro', 'gemini', 'deep', ['deep'], false, true, true, 30, 2_097_152, 1.25, 10.0, 'Deep academic synthesis for complex technical and math lectures.', false, false],
  ['gpt-4o-transcribe', 'GPT-4o Transcribe', 'openai_transcriptions', 'fast', ['fast'], false, true, false, 40, 128_000, 2.5, 10.0, 'Direct speech transcription via OpenAI audio service.', false, false],
  ['gpt-4o-audio-preview', 'GPT-4o Audio', 'openai_chat_input_audio', 'deep', ['fast', 'deep'], false, false, true, 50, 128_000, 2.5, 10.0, 'Multimodal audio-to-notes synthesis via OpenAI service.', false, false],
];

function createDefaultSeedModels(nowMs: number = 1765450000000): AdminModelRecord[] {
  return DEFAULT_SEED_MODEL_TUPLES.map(
    ([
      id,
      displayName,
      provider,
      tier,
      roles,
      enabled,
      supportsNativeOgg,
      supportsStreaming,
      priority,
      maxContextTokens,
      inputCostPer1mUsd,
      outputCostPer1mUsd,
      description,
      isDefaultFast,
      isDefaultDeep,
    ]) => ({
      id,
      displayName,
      provider,
      tier,
      roles: [...roles],
      enabled,
      supportsAudio: true,
      supportsNativeOgg,
      supportsStreaming,
      priority,
      maxContextTokens,
      inputCostPer1mUsd,
      outputCostPer1mUsd,
      description,
      isDefaultFast,
      isDefaultDeep,
      requests30d: 0,
      tokens30d: 0,
      estimatedCost30dUsd: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    }),
  );
}

function normalizeRoles(raw: unknown, fallbackTier: ModelTier): ModelRole[] {
  if (Array.isArray(raw)) {
    const valid = [...new Set(raw.filter((r): r is ModelRole => typeof r === 'string' && VALID_ROLES.has(r)))];
    if (valid.length > 0) {
      return valid;
    }
  }
  return fallbackTier === 'deep' ? ['deep'] : ['fast', 'deep'];
}

export function resolveSeedModelsFromEnv(
  env: Partial<WorkerEnv> | undefined,
  nowMs: number = Date.now(),
): AdminModelRecord[] {
  const defaultFast =
    env?.DEFAULT_FAST_MODEL && isValidModelId(env.DEFAULT_FAST_MODEL.trim())
      ? env.DEFAULT_FAST_MODEL.trim()
      : DEFAULT_FAST_MODEL_ID;
  const defaultDeep =
    env?.DEFAULT_DEEP_MODEL && isValidModelId(env.DEFAULT_DEEP_MODEL.trim())
      ? env.DEFAULT_DEEP_MODEL.trim()
      : DEFAULT_DEEP_MODEL_ID;

  let models: AdminModelRecord[] | null = null;

  if (env?.AVAILABLE_MODELS_JSON && env.AVAILABLE_MODELS_JSON.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(env.AVAILABLE_MODELS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const sanitized: AdminModelRecord[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < parsed.length; i += 1) {
          const item = parsed[i];
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const obj = item as Record<string, unknown>;
          const id = typeof obj['id'] === 'string' ? obj['id'].trim() : '';
          if (!isValidModelId(id) || seen.has(id)) continue;
          seen.add(id);
          const provider: ModelProvider =
            typeof obj['provider'] === 'string' && VALID_MODEL_PROVIDERS.has(obj['provider'])
              ? (obj['provider'] as ModelProvider)
              : 'gemini';
          const tier: ModelTier =
            typeof obj['tier'] === 'string' && VALID_TIERS.has(obj['tier'])
              ? (obj['tier'] as ModelTier)
              : 'fast';
          const displayName =
            typeof obj['displayName'] === 'string' && obj['displayName'].trim().length > 0
              ? obj['displayName'].trim().slice(0, 120)
              : id;
          sanitized.push({
            id,
            displayName,
            provider,
            tier,
            roles: normalizeRoles(obj['roles'], tier),
            enabled: typeof obj['enabled'] === 'boolean' ? obj['enabled'] : true,
            supportsAudio: typeof obj['supportsAudio'] === 'boolean' ? obj['supportsAudio'] : true,
            supportsNativeOgg:
              typeof obj['supportsNativeOgg'] === 'boolean'
                ? obj['supportsNativeOgg']
                : provider !== 'openai_chat_input_audio',
            supportsStreaming:
              typeof obj['supportsStreaming'] === 'boolean' ? obj['supportsStreaming'] : true,
            priority:
              typeof obj['priority'] === 'number' && Number.isFinite(obj['priority'])
                ? Math.max(0, Math.min(10000, Math.floor(obj['priority'])))
                : (i + 1) * 10,
            maxContextTokens:
              typeof obj['maxContextTokens'] === 'number' && Number.isFinite(obj['maxContextTokens'])
                ? Math.max(1024, Math.floor(obj['maxContextTokens']))
                : 1_048_576,
            inputCostPer1mUsd:
              typeof obj['inputCostPer1mUsd'] === 'number' &&
              Number.isFinite(obj['inputCostPer1mUsd']) &&
              obj['inputCostPer1mUsd'] >= 0
                ? obj['inputCostPer1mUsd']
                : 0,
            outputCostPer1mUsd:
              typeof obj['outputCostPer1mUsd'] === 'number' &&
              Number.isFinite(obj['outputCostPer1mUsd']) &&
              obj['outputCostPer1mUsd'] >= 0
                ? obj['outputCostPer1mUsd']
                : 0,
            description:
              typeof obj['description'] === 'string' ? obj['description'].trim().slice(0, 500) : '',
            isDefaultFast: obj['isDefaultFast'] === true || id === defaultFast,
            isDefaultDeep: obj['isDefaultDeep'] === true || id === defaultDeep,
            requests30d: 0,
            tokens30d: 0,
            estimatedCost30dUsd: 0,
            createdAt: nowMs,
            updatedAt: nowMs,
          });
        }
        if (sanitized.length > 0) {
          models = sanitized;
        }
      }
    } catch {
      // Fall back to built-in seed catalog if AVAILABLE_MODELS_JSON is malformed.
    }
  }

  if (!models) {
    models = createDefaultSeedModels(nowMs);
  }

  // Enforce single active fast default and single active deep default.
  const hasExplicitFast = models.some((m) => m.id === defaultFast && m.enabled);
  const hasExplicitDeep = models.some((m) => m.id === defaultDeep && m.enabled);
  const firstEnabled = models.find((m) => m.enabled) ?? models[0]!;
  firstEnabled.enabled = true;

  const chosenFastId = hasExplicitFast
    ? defaultFast
    : (models.find((m) => m.isDefaultFast && m.enabled)?.id ?? firstEnabled.id);
  const chosenDeepId = hasExplicitDeep
    ? defaultDeep
    : (models.find((m) => m.isDefaultDeep && m.enabled)?.id ?? firstEnabled.id);

  for (const model of models) {
    model.isDefaultFast = model.id === chosenFastId;
    model.isDefaultDeep = model.id === chosenDeepId;
  }

  return models;
}

export interface CreateModelInput {
  id: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  roles: ModelRole[];
  enabled: boolean;
  supportsAudio: boolean;
  supportsNativeOgg: boolean;
  supportsStreaming: boolean;
  priority: number;
  maxContextTokens: number;
  inputCostPer1mUsd: number;
  outputCostPer1mUsd: number;
  description: string;
  setAsDefaultFast: boolean;
  setAsDefaultDeep: boolean;
}

export function validateCreateModelInput(raw: Record<string, unknown>): CreateModelInput {
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
  if (!isValidModelId(id)) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const displayName = typeof raw['displayName'] === 'string' ? raw['displayName'].trim() : '';
  if (displayName.length < 1 || displayName.length > 120) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const provider = raw['provider'];
  if (typeof provider !== 'string' || !VALID_MODEL_PROVIDERS.has(provider)) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const tier = raw['tier'] ?? 'fast';
  if (typeof tier !== 'string' || !VALID_TIERS.has(tier)) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }

  const roles = normalizeRoles(raw['roles'], tier as ModelTier);
  const setAsDefaultFast = raw['setAsDefaultFast'] === true;
  const setAsDefaultDeep = raw['setAsDefaultDeep'] === true;
  const enabled =
    typeof raw['enabled'] === 'boolean'
      ? raw['enabled'] || setAsDefaultFast || setAsDefaultDeep
      : true;
  const supportsAudio = typeof raw['supportsAudio'] === 'boolean' ? raw['supportsAudio'] : true;
  const supportsNativeOgg =
    typeof raw['supportsNativeOgg'] === 'boolean'
      ? raw['supportsNativeOgg']
      : provider !== 'openai_chat_input_audio';
  const supportsStreaming =
    typeof raw['supportsStreaming'] === 'boolean' ? raw['supportsStreaming'] : true;

  const priorityRaw = raw['priority'] ?? 100;
  if (
    typeof priorityRaw !== 'number' ||
    !Number.isFinite(priorityRaw) ||
    priorityRaw < 0 ||
    priorityRaw > 10000
  ) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }

  const maxContextRaw = raw['maxContextTokens'] ?? 1_048_576;
  if (
    typeof maxContextRaw !== 'number' ||
    !Number.isFinite(maxContextRaw) ||
    maxContextRaw < 1024
  ) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }

  const inputCostRaw = raw['inputCostPer1mUsd'] ?? 0;
  const outputCostRaw = raw['outputCostPer1mUsd'] ?? 0;
  if (
    typeof inputCostRaw !== 'number' ||
    !Number.isFinite(inputCostRaw) ||
    inputCostRaw < 0 ||
    typeof outputCostRaw !== 'number' ||
    !Number.isFinite(outputCostRaw) ||
    outputCostRaw < 0
  ) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }

  const description = typeof raw['description'] === 'string' ? raw['description'].trim() : '';
  if (description.length > 500) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }

  return {
    id,
    displayName,
    provider: provider as ModelProvider,
    tier: tier as ModelTier,
    roles,
    enabled,
    supportsAudio,
    supportsNativeOgg,
    supportsStreaming,
    priority: Math.floor(priorityRaw),
    maxContextTokens: Math.floor(maxContextRaw),
    inputCostPer1mUsd: inputCostRaw,
    outputCostPer1mUsd: outputCostRaw,
    description,
    setAsDefaultFast,
    setAsDefaultDeep,
  };
}

export interface PatchModelInput {
  displayName?: string;
  provider?: ModelProvider;
  tier?: ModelTier;
  roles?: ModelRole[];
  enabled?: boolean;
  supportsAudio?: boolean;
  supportsNativeOgg?: boolean;
  supportsStreaming?: boolean;
  priority?: number;
  maxContextTokens?: number;
  inputCostPer1mUsd?: number;
  outputCostPer1mUsd?: number;
  description?: string;
}

export function validatePatchModelInput(raw: Record<string, unknown>): PatchModelInput {
  const patch: PatchModelInput = {};

  if (raw['displayName'] !== undefined) {
    if (
      typeof raw['displayName'] !== 'string' ||
      raw['displayName'].trim().length < 1 ||
      raw['displayName'].trim().length > 120
    ) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    patch.displayName = raw['displayName'].trim();
  }
  if (raw['provider'] !== undefined) {
    if (typeof raw['provider'] !== 'string' || !VALID_MODEL_PROVIDERS.has(raw['provider'])) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    patch.provider = raw['provider'] as ModelProvider;
  }
  if (raw['tier'] !== undefined) {
    if (typeof raw['tier'] !== 'string' || !VALID_TIERS.has(raw['tier'])) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    patch.tier = raw['tier'] as ModelTier;
  }
  if (raw['roles'] !== undefined) {
    if (!Array.isArray(raw['roles']) || raw['roles'].length === 0) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const roles = [
      ...new Set(
        raw['roles'].filter((r): r is ModelRole => typeof r === 'string' && VALID_ROLES.has(r)),
      ),
    ];
    if (roles.length === 0) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    patch.roles = roles;
  }
  for (const boolField of [
    'enabled',
    'supportsAudio',
    'supportsNativeOgg',
    'supportsStreaming',
  ] as const) {
    if (raw[boolField] !== undefined) {
      if (typeof raw[boolField] !== 'boolean') {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      patch[boolField] = raw[boolField] as boolean;
    }
  }
  if (raw['priority'] !== undefined) {
    if (
      typeof raw['priority'] !== 'number' ||
      !Number.isFinite(raw['priority']) ||
      raw['priority'] < 0 ||
      raw['priority'] > 10000
    ) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    patch.priority = Math.floor(raw['priority']);
  }
  if (raw['maxContextTokens'] !== undefined) {
    if (
      typeof raw['maxContextTokens'] !== 'number' ||
      !Number.isFinite(raw['maxContextTokens']) ||
      raw['maxContextTokens'] < 1024
    ) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    patch.maxContextTokens = Math.floor(raw['maxContextTokens']);
  }
  if (raw['inputCostPer1mUsd'] !== undefined) {
    if (
      typeof raw['inputCostPer1mUsd'] !== 'number' ||
      !Number.isFinite(raw['inputCostPer1mUsd']) ||
      raw['inputCostPer1mUsd'] < 0
    ) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    patch.inputCostPer1mUsd = raw['inputCostPer1mUsd'];
  }
  if (raw['outputCostPer1mUsd'] !== undefined) {
    if (
      typeof raw['outputCostPer1mUsd'] !== 'number' ||
      !Number.isFinite(raw['outputCostPer1mUsd']) ||
      raw['outputCostPer1mUsd'] < 0
    ) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    patch.outputCostPer1mUsd = raw['outputCostPer1mUsd'];
  }
  if (raw['description'] !== undefined) {
    if (typeof raw['description'] !== 'string' || raw['description'].trim().length > 500) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    patch.description = raw['description'].trim();
  }

  return patch;
}

export function sortModelsByPriority(models: readonly AdminModelRecord[]): AdminModelRecord[] {
  return [...models].sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function toPublicModel(model: AdminModelRecord): PublicModelDescriptor {
  return {
    id: model.id,
    displayName: model.displayName,
    provider: model.provider,
    tier: model.tier,
    roles: [...model.roles],
    supportsAudio: model.supportsAudio,
    supportsNativeOgg: model.supportsNativeOgg,
    supportsStreaming: model.supportsStreaming,
    priority: model.priority,
    description: model.description,
    isDefaultFast: model.isDefaultFast,
    isDefaultDeep: model.isDefaultDeep,
  };
}

export function resolveDefaultModelIds(models: readonly AdminModelRecord[]): {
  defaultFastModelId: string;
  defaultDeepModelId: string;
} {
  const sorted = sortModelsByPriority(models);
  const enabled = sorted.filter((m) => m.enabled);
  const fallbackId = enabled[0]?.id ?? sorted[0]?.id ?? DEFAULT_FAST_MODEL_ID;
  const defaultFastModelId =
    enabled.find((m) => m.isDefaultFast)?.id ??
    enabled.find((m) => m.roles.includes('fast'))?.id ??
    fallbackId;
  const defaultDeepModelId =
    enabled.find((m) => m.isDefaultDeep)?.id ??
    enabled.find((m) => m.roles.includes('deep'))?.id ??
    fallbackId;
  return { defaultFastModelId, defaultDeepModelId };
}

export function buildPublicModelCatalogResponse(
  models: readonly AdminModelRecord[],
  options: {
    authenticated: boolean;
    serverModeAvailable: boolean;
    serverModeReason?: 'disabled' | 'no_provider_keys';
    byokAllowed: boolean;
    userQuota?: PublicModelCatalogResponse['userQuota'];
  },
): PublicModelCatalogResponse {
  const sortedEnabled = sortModelsByPriority(models).filter((m) => m.enabled);
  const { defaultFastModelId, defaultDeepModelId } = resolveDefaultModelIds(models);
  const updatedAt = models.reduce((max, m) => Math.max(max, m.updatedAt), 0) || Date.now();
  const effectiveServerModeAvailable = options.serverModeAvailable && sortedEnabled.length > 0;
  const effectiveReason = effectiveServerModeAvailable
    ? undefined
    : (options.serverModeReason ?? (sortedEnabled.length === 0 ? 'disabled' : undefined));

  const response: PublicModelCatalogResponse = {
    catalogVersion: 1,
    updatedAt,
    defaultFastModel: defaultFastModelId,
    defaultDeepModel: defaultDeepModelId,
    defaultFastModelId,
    defaultDeepModelId,
    serverModeAvailable: effectiveServerModeAvailable,
    byokAllowed: options.byokAllowed,
    authenticated: options.authenticated,
    serverVersion: CLOUD_BACKBONE_VERSION,
    models: sortedEnabled.map(toPublicModel),
  };

  if (effectiveReason) {
    response.serverModeReason = effectiveReason;
  }

  if (options.userQuota) {
    response.userQuota = options.userQuota;
  }

  return response;
}

/**
 * Enforces the server-configured AI model allowlist for `/v1/synthesis/:action` (Issue #78).
 * Derives authoritative provider binding from the server catalog entry.
 */
export function resolveSynthesisModelFromCatalog(
  models: readonly AdminModelRecord[],
  action: SynthesisAction,
  requestedModel?: string,
  requestedProvider?: SynthesisProvider,
  hasAudio: boolean = false,
): AdminModelRecord {
  const { defaultFastModelId, defaultDeepModelId } = resolveDefaultModelIds(models);
  const trimmedModel = typeof requestedModel === 'string' ? requestedModel.trim() : '';

  let selected: AdminModelRecord | undefined;

  if (!trimmedModel) {
    const defaultId = action === 'chunk_synthesis' ? defaultFastModelId : defaultDeepModelId;
    selected = models.find((m) => m.id === defaultId && m.enabled);
    if (!selected) {
      selected = sortModelsByPriority(models).find((m) => m.enabled);
    }
    if (!selected) {
      throw new CloudApiError(400, 'MODEL_NOT_AVAILABLE');
    }
  } else {
    if (!isValidModelId(trimmedModel)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    selected = models.find((m) => m.id === trimmedModel);
    if (!selected) {
      throw new CloudApiError(400, 'MODEL_NOT_AVAILABLE');
    }
    if (!selected.enabled) {
      throw new CloudApiError(400, 'MODEL_DISABLED');
    }
  }

  if (requestedProvider !== undefined && requestedProvider !== selected.provider) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }

  if (hasAudio && !selected.supportsAudio) {
    throw new CloudApiError(422, 'SYNTHESIS_AUDIO_UNSUPPORTED');
  }

  return selected;
}

export interface DetailedUsageCostResult {
  grossCostUsd: number;
  netCostUsd: number;
  costSavedUsd: number;
}

const GEMINI_CACHED_INPUT_RATE_MULTIPLIER = 0.25;
const OPENAI_CACHED_INPUT_RATE_MULTIPLIER = 0.5;

function roundMicroUsd(raw: number): number {
  return Math.round(Math.max(0, raw) * 1_000_000) / 1_000_000;
}

/**
 * Computes gross, net, and prompt-cache-saved USD cost for a synthesis call.
 * Expects normalized token counts where `cachedInputTokens <= inputTokens` and
 * `totalOutputBillable = outputTokens + thoughtTokens` (OpenAI reasoning tokens are
 * pre-split out of completion_tokens in NoteSynthesisModule so they are never double-billed).
 */
export function estimateDetailedUsageCostUsd(
  model: Pick<AdminModelRecord, 'inputCostPer1mUsd' | 'outputCostPer1mUsd'> & {
    provider?: ModelProvider;
  },
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    thoughtTokens?: number;
    provider?: ModelProvider;
  },
): DetailedUsageCostResult {
  const inputTokens = Math.max(0, usage.inputTokens);
  const outputTokens = Math.max(0, usage.outputTokens);
  const thoughtTokens = Math.max(0, usage.thoughtTokens ?? 0);
  const cachedInputTokens = Math.min(inputTokens, Math.max(0, usage.cachedInputTokens ?? 0));
  const uncachedInputTokens = inputTokens - cachedInputTokens;
  const provider = usage.provider ?? model.provider ?? 'gemini';
  const cachedMultiplier =
    provider === 'gemini'
      ? GEMINI_CACHED_INPUT_RATE_MULTIPLIER
      : OPENAI_CACHED_INPUT_RATE_MULTIPLIER;

  const outputCost = ((outputTokens + thoughtTokens) / 1_000_000) * model.outputCostPer1mUsd;
  const grossRaw = (inputTokens / 1_000_000) * model.inputCostPer1mUsd + outputCost;
  const netRaw =
    (uncachedInputTokens / 1_000_000) * model.inputCostPer1mUsd +
    (cachedInputTokens / 1_000_000) * model.inputCostPer1mUsd * cachedMultiplier +
    outputCost;

  const grossCostUsd = roundMicroUsd(grossRaw);
  const netCostUsd = roundMicroUsd(Math.min(grossRaw, netRaw));
  const costSavedUsd = roundMicroUsd(Math.max(0, grossCostUsd - netCostUsd));
  return { grossCostUsd, netCostUsd, costSavedUsd };
}

function isGeminiConfiguredInEnv(env: Partial<WorkerEnv> | undefined): boolean {
  if (!env) return false;
  if (maskSecretHint(env.GEMINI_API_KEY).secretConfigured) return true;
  const rawPool = env.GEMINI_API_KEYS?.trim() ?? '';
  return rawPool.length > 0 && !rawPool.startsWith('REPLACE_WITH_');
}

/**
 * Resolves the Gemini model for `/v1/synthesis/visual_grounding` without altering
 * `AdminModelRecord`, `ModelRole`, or the public audio model catalog.
 */
export function resolveVisionModelFromCatalog(
  models: readonly AdminModelRecord[],
  mode: VisualGroundingMode,
  env?: Partial<WorkerEnv>,
  options?: { geminiConfigured?: boolean },
): AdminModelRecord {
  const sorted = sortModelsByPriority(models);
  const enabledGemini = sorted.filter((m) => m.enabled && m.provider === 'gemini');
  const activeFastGemini =
    enabledGemini.find((m) => m.isDefaultFast) ??
    enabledGemini.find((m) => m.roles.includes('fast')) ??
    enabledGemini[0];

  if (!activeFastGemini) {
    throw new CloudApiError(400, 'MODEL_NOT_AVAILABLE');
  }

  if (mode === 'triage') {
    return activeFastGemini;
  }

  const geminiConfigured =
    options?.geminiConfigured === true || isGeminiConfiguredInEnv(env);
  if (!geminiConfigured) {
    return activeFastGemini;
  }

  const envVision = env?.DEFAULT_VISION_MODEL?.trim();
  const targetId =
    envVision && isValidModelId(envVision)
      ? envVision
      : DEFAULT_VISION_GROUND_MODEL_ID;

  const matched = models.find((m) => m.id === targetId && m.provider === 'gemini');
  if (matched) {
    return matched;
  }

  const seedMatched = DEFAULT_SEED_MODEL_TUPLES.find(
    (tuple) => tuple[0] === targetId && tuple[2] === 'gemini',
  );
  if (seedMatched) {
    return {
      ...activeFastGemini,
      id: targetId,
      displayName: seedMatched[1],
      provider: 'gemini',
      tier: seedMatched[3],
      inputCostPer1mUsd: seedMatched[10],
      outputCostPer1mUsd: seedMatched[11],
    };
  }

  const defaultVisionCatalog = models.find(
    (m) => m.id === DEFAULT_VISION_GROUND_MODEL_ID && m.provider === 'gemini',
  );
  const pricingSource = defaultVisionCatalog ?? activeFastGemini;

  return {
    ...pricingSource,
    id: targetId,
    provider: 'gemini',
  };
}

export function estimateUsageCostUsd(
  model: Pick<AdminModelRecord, 'inputCostPer1mUsd' | 'outputCostPer1mUsd'> & {
    provider?: ModelProvider;
  },
  inputTokens: number,
  outputTokens: number,
  options?: { cachedInputTokens?: number; thoughtTokens?: number; provider?: ModelProvider },
): number {
  return estimateDetailedUsageCostUsd(model, {
    inputTokens,
    outputTokens,
    cachedInputTokens: options?.cachedInputTokens,
    thoughtTokens: options?.thoughtTokens,
    provider: options?.provider,
  }).netCostUsd;
}
