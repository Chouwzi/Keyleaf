import { describe, expect, it, vi } from 'vitest';
import { parseAiPatchJson } from './pcAiPipeline';
import { PcAudioPlayerController } from './pcAudioEngine';

describe('Apple HIG Studio Redesign — Bridge & Audio Engine Contracts', () => {
  it('parses and caps suggested_questions (max 2, plain text) from Deep Summary JSON responses', () => {
    const parsed = parseAiPatchJson(
      JSON.stringify({
        ops: [],
        suggested_questions: [
          '**Compare BFS vs Dijkstra** edge weights?',
          'Why does Bellman-Ford handle negative edges? 🎯',
          'Third extra question must be dropped',
        ],
      }),
    );

    expect(parsed.suggestedQuestions).toEqual([
      'Compare BFS vs Dijkstra edge weights?',
      'Why does Bellman-Ford handle negative edges?',
    ]);
  });

  it('returns false from PcAudioPlayerController.seek/togglePlayPause when audio is missing and resolves live audio snapshots', async () => {
    const onProgress = vi.fn();
    const controller = new PcAudioPlayerController(onProgress);
    const missingSeek = await controller.seek('missing_lecture', 4_000, 60_000);
    expect(missingSeek).toBe(false);

    const missingToggle = await controller.togglePlayPause('missing_lecture', null, 60_000);
    expect(missingToggle).toBe(false);
    controller.reset();

    // Live audio snapshot resolution via resolveLiveAudio option
    const resolveLiveAudio = vi.fn().mockResolvedValue(null);
    const liveController = new PcAudioPlayerController(onProgress, { resolveLiveAudio });
    await liveController.seek('active_live_lecture', 2_000, 30_000);
    expect(resolveLiveAudio).toHaveBeenCalledWith('active_live_lecture');
    liveController.invalidateLectureMedia('active_live_lecture');
    liveController.reset();
  });
});
