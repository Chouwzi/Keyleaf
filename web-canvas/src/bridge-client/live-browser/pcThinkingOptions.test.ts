import { describe, expect, it } from 'vitest';
import type { AppSettings } from '../types';
import { resolveThinkingEffort, withThinkingEffort } from './pcThinkingOptions';

const settings: AppSettings = {
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  apiKey: 'test-key',
  liveModel: 'gemini-3.8-flash',
  consolidatorModel: 'gemini-3.8-flash',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

describe('pcThinkingOptions', () => {
  it('leaves model defaults untouched unless a level is selected', () => {
    const payload = { model: 'gemini-3.8-flash' };
    expect(resolveThinkingEffort(settings)).toBeNull();
    expect(withThinkingEffort(settings, payload)).toBe(payload);
  });

  it('sends Google Gemini thinking settings through the compatibility extension', () => {
    const payload = withThinkingEffort(
      { ...settings, thinkingEffortMode: 'low' },
      { model: 'gemini-3.8-flash' },
    );
    expect(payload).toEqual({
      model: 'gemini-3.8-flash',
      extra_body: { google: { thinking_config: { thinking_level: 'low' } } },
    });
  });

  it('maps Gemini 2.5 quick levels to the compatibility effort setting', () => {
    const payload = withThinkingEffort(
      { ...settings, thinkingEffortMode: 'medium' },
      { model: 'gemini-2.5-flash' },
    );
    expect(payload).toEqual({ model: 'gemini-2.5-flash', reasoning_effort: 'medium' });
  });

  it('treats a custom number on Gemini 2.5 as a thinking budget', () => {
    const payload = withThinkingEffort(
      { ...settings, thinkingEffortMode: 'custom', customThinkingEffort: '4096' },
      { model: 'gemini-2.5-flash' },
    );
    expect(payload.extra_body).toEqual({
      google: { thinking_config: { thinking_budget: 4096 } },
    });
  });

  it('accepts dynamic budget -1 and bounds Gemini 2.5 custom budgets', () => {
    const dynamic = withThinkingEffort(
      { ...settings, thinkingEffortMode: 'custom', customThinkingEffort: '-1' },
      { model: 'models/gemini-2.5-flash' },
    );
    expect(dynamic.extra_body).toEqual({ google: { thinking_config: { thinking_budget: -1 } } });

    const outOfRange = withThinkingEffort(
      { ...settings, thinkingEffortMode: 'custom', customThinkingEffort: '999999999999' },
      { model: 'gemini-2.5-flash' },
    );
    expect(outOfRange).not.toHaveProperty('extra_body');
  });

  it('preserves existing Gemini extension fields and accepts custom model levels', () => {
    const payload = withThinkingEffort(
      { ...settings, thinkingEffortMode: 'custom', customThinkingEffort: ' xhigh ' },
      { model: 'gemini-4-hydrogen', extra_body: { google: { include_thoughts: true } } },
    );
    expect(payload.extra_body).toEqual({
      google: {
        include_thoughts: true,
        thinking_config: { thinking_level: 'xhigh' },
      },
    });
  });

  it('uses the OpenAI-compatible field for other providers', () => {
    const payload = withThinkingEffort(
      { ...settings, baseUrl: 'https://api.example.com/v1', thinkingEffortMode: 'high' },
      { model: 'example-model' },
    );
    expect(payload).toEqual({ model: 'example-model', reasoning_effort: 'high' });
  });

  it('omits a blank custom level safely', () => {
    const custom = { ...settings, thinkingEffortMode: 'custom' as const, customThinkingEffort: ' ' };
    expect(resolveThinkingEffort(custom)).toBeNull();
    expect(withThinkingEffort(custom, { model: 'gemini-3.8-flash' })).toEqual({
      model: 'gemini-3.8-flash',
    });
  });
});
