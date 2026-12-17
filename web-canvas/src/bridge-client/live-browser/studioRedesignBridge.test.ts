// @vitest-environment happy-dom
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

  it('refreshes live-recording audio buffer on consecutive seek past cached duration between checkpoints', async () => {
    const onProgress = vi.fn();
    let durationSec = 5;
    const mockDecodeAudioData = vi.fn().mockImplementation(async () => ({
      duration: durationSec,
      numberOfChannels: 1,
      sampleRate: 16_000,
      length: durationSec * 16_000,
      getChannelData: () => new Float32Array(durationSec * 16_000),
    }));
    const mockStart = vi.fn();
    const mockStop = vi.fn();
    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      decodeAudioData = mockDecodeAudioData;
      createBuffer = vi.fn().mockImplementation((channels: number, length: number, sampleRate: number) => {
        const data = new Float32Array(length);
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: () => data,
        };
      });
      createBufferSource = vi.fn().mockReturnValue({
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: mockStart,
        stop: mockStop,
      });
    }
    const origAudioContext = window.AudioContext;
    Object.defineProperty(window, 'AudioContext', {
      configurable: true,
      writable: true,
      value: FakeAudioContext,
    });

    try {
      const resolveLiveAudio = vi.fn().mockImplementation(async () => [
        {
          blob: new Blob([new Uint8Array(64)], { type: 'audio/wav' }),
          durationMs: durationSec * 1000,
          mimeType: 'audio/wav',
          createdAt: Date.now(),
        },
      ]);
      const controller = new PcAudioPlayerController(onProgress, { resolveLiveAudio });

      // First seek at t=5s -> loads 5s live snapshot
      expect(await controller.seek('live_lec', 4_000, 5_000)).toBe(true);
      expect(resolveLiveAudio).toHaveBeenCalledTimes(1);
      expect(controller.getState().durationMs).toBe(5_000);

      // Consecutive seek at t=8s (past cached 5s duration, before next checkpoint) -> forces refresh!
      durationSec = 9;
      expect(await controller.seek('live_lec', 7_000, 9_000)).toBe(true);
      expect(resolveLiveAudio).toHaveBeenCalledTimes(2);
      expect(controller.getState().durationMs).toBe(9_000);
      controller.reset();
    } finally {
      Object.defineProperty(window, 'AudioContext', {
        configurable: true,
        writable: true,
        value: origAudioContext,
      });
    }
  });
});
