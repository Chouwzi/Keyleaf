import { describe, expect, it } from 'vitest';
import { buildConsolidationSystemPrompt, buildLiveSystemPrompt } from './pcAiPipeline';

const meeting = { summaryStyle: 'meeting' } as const;
const hedgeRule = 'để sau xem lại';

describe('meeting prompt rules — live pass', () => {
  it('keeps a hedge out of the settled section', () => {
    const prompt = buildLiveSystemPrompt('', meeting);
    expect(prompt).toContain(hedgeRule);
    expect(prompt).toContain('"Đã chốt"');
  });

  it('says the three headings are plain h2 blocks without hashes', () => {
    const prompt = buildLiveSystemPrompt('', meeting);
    expect(prompt).toContain('plain "h2" block');
    expect(prompt).toContain('no leading "##"');
  });

  it('leaves every other style untouched', () => {
    for (const style of ['study', 'concise', 'auto', 'custom'] as const) {
      const prompt = buildLiveSystemPrompt('', { summaryStyle: style });
      expect(prompt).not.toContain(hedgeRule);
    }
  });
});

describe('meeting prompt rules — consolidation pass', () => {
  it('carries the same hedge rule as the live pass', () => {
    const prompt = buildConsolidationSystemPrompt('', meeting);
    expect(prompt).toContain(hedgeRule);
  });

  it('warns that the cleanup pass may not promote a hedge', () => {
    const prompt = buildConsolidationSystemPrompt('', meeting);
    expect(prompt).toContain('never as a decision');
  });

  it('keeps the three headings free of markdown hashes', () => {
    const prompt = buildConsolidationSystemPrompt('', meeting);
    expect(prompt).toContain('without "##"');
  });

  it('leaves every other style untouched', () => {
    for (const style of ['study', 'concise', 'auto', 'custom'] as const) {
      const prompt = buildConsolidationSystemPrompt('', { summaryStyle: style });
      expect(prompt).not.toContain(hedgeRule);
    }
  });
});
