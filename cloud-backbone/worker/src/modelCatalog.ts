import type { SynthesisAction, SynthesisProvider } from './noteSynthesis';
import {
  CLOUD_BACKBONE_VERSION,
  CloudApiError,
  isValidModelId,
  type AdminModelRecord,
  type ModelProvider,
  type ModelRole,
  type ModelTier,
  type PublicModelCatalogResponse,
  type PublicModelDescriptor,
  type WorkerEnv,
} from './types';

export const DEFAULT_FAST_MODEL_ID = 'gemini-flash-lite-latest';
export const DEFAULT_DEEP_MODEL_ID = 'gemini-flash-lite-latest';

const VALID_PROVIDERS: ReadonlySet<string> = new Set<ModelProvider>([
  'gemini',
  'openai_transcriptions',
  'openai_chat_input_audio',
]);
const VALID_TIERS: ReadonlySet<string> = new Set<ModelTier>(['fast', 'balanced', 'deep']);
const VALID_ROLES: ReadonlySet<string> = new Set<ModelRole>(['fast', 'deep']);

export function createDefaultSeedModels(nowMs: number = 1765450000000): AdminModelRecord[] {
  return [
    {
      id: 'gemini-flash-lite-latest',
      displayName: 'Gemini Flash Lite',
      provider: 'gemini',
      tier: 'fast',
      roles: ['fast', 'deep'],
      enabled: true,
      supportsAudio: true,
      supportsNativeOgg: true,
      supportsStreaming: true,
      priority: 10,
      maxContextTokens: 1_048_576,
      inputCostPer1mUsd: 0.075,
      outputCostPer1mUsd: 0.3,
      description: 'Fast everyday lecture note capture and structured summaries.',
      isDefaultFast: true,
      isDefaultDeep: true,
      requests30d: 0,
      tokens30d: 0,
      estimatedCost30dUsd: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      provider: 'gemini',
      tier: 'balanced',
      roles: ['fast', 'deep'],
      enabled: false,
      supportsAudio: true,
      supportsNativeOgg: true,
      supportsStreaming: true,
      priority: 20,
      maxContextTokens: 1_048_576,
      inputCostPer1mUsd: 0.3,
      outputCostPer1mUsd: 2.5,
      description: 'Balanced reasoning and rich multi-section lecture synthesis.',
      isDefaultFast: false,
      isDefaultDeep: false,
      requests30d: 0,
      tokens30d: 0,
      estimatedCost30dUsd: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      provider: 'gemini',
      tier: 'deep',
      roles: ['deep'],
      enabled: false,
      supportsAudio: true,
      supportsNativeOgg: true,
      supportsStreaming: true,
      priority: 30,
      maxContextTokens: 2_097_152,
      inputCostPer1mUsd: 1.25,
      outputCostPer1mUsd: 10.0,
      description: 'Deep academic synthesis for complex technical and math lectures.',
      isDefaultFast: false,
      isDefaultDeep: false,
      requests30d: 0,
      tokens30d: 0,
      estimatedCost30dUsd: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'gpt-4o-transcribe',
      displayName: 'GPT-4o Transcribe',
      provider: 'openai_transcriptions',
      tier: 'fast',
      roles: ['fast'],
      enabled: false,
      supportsAudio: true,
      supportsNativeOgg: true,
      supportsStreaming: false,
      priority: 40,
      maxContextTokens: 128_000,
      inputCostPer1mUsd: 2.5,
      outputCostPer1mUsd: 10.0,
      description: 'Direct speech transcription via OpenAI audio service.',
      isDefaultFast: false,
      isDefaultDeep: false,
      requests30d: 0,
      tokens30d: 0,
      estimatedCost30dUsd: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'gpt-4o-audio-preview',
      displayName: 'GPT-4o Audio',
      provider: 'openai_chat_input_audio',
      tier: 'deep',
      roles: ['fast', 'deep'],
      enabled: false,
      supportsAudio: true,
      supportsNativeOgg: false,
      supportsStreaming: true,
      priority: 50,
      maxContextTokens: 128_000,
      inputCostPer1mUsd: 2.5,
      outputCostPer1mUsd: 10.0,
      description: 'Multimodal audio-to-notes synthesis via OpenAI service.',
      isDefaultFast: false,
      isDefaultDeep: false,
      requests30d: 0,
      tokens30d: 0,
      estimatedCost30dUsd: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    },
  ];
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
            typeof obj['provider'] === 'string' && VALID_PROVIDERS.has(obj['provider'])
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
  if (typeof provider !== 'string' || !VALID_PROVIDERS.has(provider)) {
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
    if (typeof raw['provider'] !== 'string' || !VALID_PROVIDERS.has(raw['provider'])) {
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

export function toPublicModel(model: AdminModelRecord): PublicModelDescriptor {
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
    byokAllowed: boolean;
    userQuota?: PublicModelCatalogResponse['userQuota'];
  },
): PublicModelCatalogResponse {
  const sortedEnabled = sortModelsByPriority(models).filter((m) => m.enabled);
  const { defaultFastModelId, defaultDeepModelId } = resolveDefaultModelIds(models);
  const updatedAt = models.reduce((max, m) => Math.max(max, m.updatedAt), 0) || Date.now();

  const response: PublicModelCatalogResponse = {
    catalogVersion: 1,
    updatedAt,
    defaultFastModel: defaultFastModelId,
    defaultDeepModel: defaultDeepModelId,
    defaultFastModelId,
    defaultDeepModelId,
    serverModeAvailable: options.serverModeAvailable && sortedEnabled.length > 0,
    byokAllowed: options.byokAllowed,
    byokSupported: options.byokAllowed,
    authenticated: options.authenticated,
    serverVersion: CLOUD_BACKBONE_VERSION,
    models: sortedEnabled.map(toPublicModel),
  };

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

export function estimateUsageCostUsd(
  model: Pick<AdminModelRecord, 'inputCostPer1mUsd' | 'outputCostPer1mUsd'>,
  inputTokens: number,
  outputTokens: number,
): number {
  const raw =
    (Math.max(0, inputTokens) / 1_000_000) * model.inputCostPer1mUsd +
    (Math.max(0, outputTokens) / 1_000_000) * model.outputCostPer1mUsd;
  return Math.round(raw * 1_000_000) / 1_000_000;
}
