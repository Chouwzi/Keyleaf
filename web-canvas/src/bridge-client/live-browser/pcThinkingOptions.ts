import type { AppSettings, ThinkingEffortMode } from '../types';

const VALID_MODES: ReadonlySet<string> = new Set([
  'model-default',
  'low',
  'medium',
  'high',
  'custom',
]);

export function resolveThinkingEffort(settings: AppSettings): string | null {
  const mode = VALID_MODES.has(String(settings.thinkingEffortMode))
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
      return new URL(settings.baseUrl).hostname === 'generativelanguage.googleapis.com';
    } catch {
      return false;
    }
  })();

  if (!isGeminiApi) return { ...payload, reasoning_effort: level };

  const model = String(payload.model ?? '').toLowerCase().replace(/^models\//, '');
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
  return {
    ...payload,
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
