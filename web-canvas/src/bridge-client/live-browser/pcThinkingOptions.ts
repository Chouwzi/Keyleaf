import type { AiChatThinkingPreset } from '../../shared/workspaceIntents';
import type { AppSettings, ThinkingEffortMode } from '../types';

const VALID_MODES: ReadonlySet<string> = new Set([
  'model-default',
  'low',
  'medium',
  'high',
  'custom',
]);

function isGemini3FlashLiteModel(modelName: string): boolean {
  const normalized = modelName.trim().toLowerCase().replace(/^models\//, '');
  return normalized.startsWith('gemini-3') && normalized.includes('flash-lite');
}

/**
 * Returns a shallow copy of `settings` with a per-request thinking preset override
 * (`auto` leaves stored settings untouched; `fast` maps to `minimal` on Gemini 3.x Flash Lite
 * or `low` elsewhere; `deep` maps to `high`). Never mutates the input object.
 */
export function applyThinkingPresetOverride(
  settings: AppSettings,
  preset: AiChatThinkingPreset | undefined,
): AppSettings {
  if (!preset || preset === 'auto') {
    return settings;
  }
  if (preset === 'deep') {
    return {
      ...settings,
      thinkingEffortMode: 'high',
    };
  }
  const activeModel = settings.consolidatorModel.trim() || settings.liveModel.trim();
  if (isGemini3FlashLiteModel(activeModel)) {
    return {
      ...settings,
      thinkingEffortMode: 'custom',
      customThinkingEffort: 'minimal',
    };
  }
  return {
    ...settings,
    thinkingEffortMode: 'low',
  };
}

export function resolveThinkingEffort(settings: AppSettings): string | null {
  const mode = typeof settings.thinkingEffortMode === 'string' && VALID_MODES.has(settings.thinkingEffortMode)
    ? (settings.thinkingEffortMode as ThinkingEffortMode)
    : 'model-default';
  if (mode === 'model-default') return null;
  if (mode !== 'custom') return mode;
  const custom = settings.customThinkingEffort?.trim().slice(0, 48) ?? '';
  return custom || null;
}

export function withThinkingEffort(
  settings: AppSettings,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const level = resolveThinkingEffort(settings);
  if (!level) return payload;

  const isGeminiApi = (() => {
    try {
      return new URL(settings.baseUrl).hostname.replace(/\.$/, '') === 'generativelanguage.googleapis.com';
    } catch {
      return false;
    }
  })();

  if (!isGeminiApi) return { ...payload, reasoning_effort: level };

  const model = String(payload.model ?? '').trim().toLowerCase().replace(/^models\//, '');
  if (model.startsWith('gemini-2.5-')) {
    if (/^-?\d+$/.test(level)) {
      const budget = Number(level);
      if (budget < -1 || budget > 24576) return payload;
      return withGeminiThinkingConfig(payload, { thinking_budget: budget });
    }
    return { ...payload, reasoning_effort: level };
  }

  return withGeminiThinkingConfig(payload, { thinking_level: level });
}

function withGeminiThinkingConfig(
  payload: Record<string, unknown>,
  thinkingConfig: Record<string, unknown>,
): Record<string, unknown> {
  const currentExtraBody = isRecord(payload.extra_body) ? payload.extra_body : {};
  const currentGoogle = isRecord(currentExtraBody.google) ? currentExtraBody.google : {};
  const currentThinking = isRecord(currentGoogle.thinking_config)
    ? currentGoogle.thinking_config
    : {};
  const { reasoning_effort: _reasoningEffort, ...rest } = payload;
  return {
    ...rest,
    extra_body: {
      ...currentExtraBody,
      google: {
        ...currentGoogle,
        thinking_config: { ...currentThinking, ...thinkingConfig },
      },
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
