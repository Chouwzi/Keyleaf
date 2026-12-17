// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { createDefaultReportCustomization } from '../../shared/studioReportEngine';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { InMemoryHostLink } from '../inMemoryHostLink';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import { parseAiPatchJson, type PcAiClientLike } from './pcAiPipeline';
import { PcAudioPlayerController } from './pcAudioEngine';
import { StudioArtifactsStore } from './studioArtifactsStore';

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

  it('persists Practice & Report artifacts end-to-end on InMemoryHostLink and updates scope summary counts', async () => {
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
    const lecture = link.store.getLectures()[0]!;
    const scope = { scopeKind: 'lecture' as const, scopeId: lecture.id };

    await link.studioArtifacts.saveActionItem({
      id: 'act_bridge_1',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: lecture.id,
      title: 'Confirm cache eviction benchmark results',
      status: 'open',
      assignee: 'Linh',
      isMine: false,
      dueDate: 'Friday',
      dueIsoDate: null,
      priority: 'high',
      category: 'action',
      origin: 'manual',
      createdAt: 1000,
      updatedAt: 1000,
    });

    // Quiz generation + persistence
    const quizRes = await link.studioArtifacts.generateQuiz(scope, {
      difficulty: 'standard',
      questionCount: 4,
      language: 'en',
    });
    expect(quizRes.quiz).not.toBeNull();
    expect(await link.studioArtifacts.listQuizzes(scope)).toHaveLength(1);

    // Flashcard generation + SRS preservation on refresh
    const fcRes = await link.studioArtifacts.generateFlashcards(scope, { language: 'en' });
    expect(fcRes.deck).not.toBeNull();
    const firstCard = fcRes.deck!.cards[0]!;
    const reviewedDeck = {
      ...fcRes.deck!,
      cards: fcRes.deck!.cards.map((c, i) =>
        i === 0 ? { ...c, srs: { ...c.srs, repetitions: 3, intervalDays: 14 } } : c,
      ),
    };
    await link.studioArtifacts.saveFlashcardDeck(reviewedDeck);
    const refreshedDeck = await link.studioArtifacts.generateFlashcards(scope, { language: 'en' });
    const preserved = refreshedDeck.deck!.cards.find((c) => c.id === firstCard.id);
    expect(preserved?.srs.repetitions).toBe(3);

    // Report generation (includes saved action items) + locked section preservation + section regen
    const customization = createDefaultReportCustomization('meeting_minutes', 'en');
    const reportRes = await link.studioArtifacts.generateReport(scope, {
      templateId: 'meeting_minutes',
      customization,
    });
    expect(reportRes.report).not.toBeNull();
    expect(await link.studioArtifacts.listReports(scope)).toHaveLength(1);
    const actionsSection = reportRes.report!.sections.find((s) => s.kind === 'action_items');
    expect(actionsSection?.bodyMd).toContain('Confirm cache eviction benchmark results');

    const lockedTarget = reportRes.report!.sections[0]!;
    const lockedDoc = {
      ...reportRes.report!,
      sections: reportRes.report!.sections.map((s) =>
        s.id === lockedTarget.id ? { ...s, bodyMd: 'User locked summary prose.', lockedByUser: true } : s,
      ),
    };
    await link.studioArtifacts.saveReport(lockedDoc);
    const regenDoc = await link.studioArtifacts.generateReport(scope, {
      templateId: 'meeting_minutes',
      customization,
      existingDoc: lockedDoc,
    });
    expect(regenDoc.report!.sections.find((s) => s.id === lockedTarget.id)?.bodyMd).toBe(
      'User locked summary prose.',
    );

    const unlockedSection = regenDoc.report!.sections.find((s) => !s.lockedByUser)!;
    const secRes = await link.studioArtifacts.regenerateReportSection(
      scope,
      regenDoc.report!,
      unlockedSection.id,
    );
    expect(secRes.changed).toBe(true);
    const storedReports = await link.studioArtifacts.listReports(scope);
    expect(storedReports[0]!.updatedAt).toBe(secRes.report.updatedAt);

    // Scope summary reflects live counts
    const summary = await link.studioArtifacts.getScopeSummary(scope);
    expect(summary.quizCount).toBe(1);
    expect(summary.dueFlashcardCount).toBeGreaterThan(0);
    expect(summary.reportCount).toBe(1);

    // Deletions clean up cleanly
    await link.studioArtifacts.deleteQuiz(quizRes.quiz!.id, scope);
    await link.studioArtifacts.deleteFlashcardDeck(refreshedDeck.deck!.id, scope);
    await link.studioArtifacts.deleteReport(secRes.report.id, scope);
    expect(await link.studioArtifacts.listQuizzes(scope)).toEqual([]);
    expect(await link.studioArtifacts.listFlashcardDecks(scope)).toEqual([]);
    expect(await link.studioArtifacts.listReports(scope)).toEqual([]);
    link.dispose();
  });

  it('persists Practice & Report runs on BrowserLiveHostLink and blocks stale writes across scopeEpoch switches', async () => {
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultEndpoint: {
        baseUrl: 'https://api.example.com/v1',
        liveModel: 'm-fast',
        consolidatorModel: 'm-deep',
        cfAccessClientId: '',
      },
      defaultSecrets: { apiKey: 'sk-test', cfAccessClientSecret: '' },
      seedDemo: true,
    });
    const studioStore = new StudioArtifactsStore({ useMemoryOnly: true });
    let releaseSlowAi: (() => void) | null = null;
    const slowAiClient = {
      completeStructuredJson: vi.fn(
        () =>
          new Promise<{ rawContent: string }>((resolve) => {
            releaseSlowAi = () => resolve({ rawContent: '{"invalid":true}' });
          }),
      ),
    } as unknown as PcAiClientLike;

    const link = new BrowserLiveHostLink({
      store,
      studioArtifactsStore: studioStore,
      aiClient: slowAiClient,
    });

    try {
      const lecture = store.getLectures()[0]!;
      const scope = { scopeKind: 'lecture' as const, scopeId: lecture.id };

      // Offline (useAi: false) deterministic generation persists cleanly
      const quizRes = await link.studioArtifacts.generateQuiz(scope, { useAi: false, questionCount: 3 });
      expect(quizRes.quiz).not.toBeNull();
      expect(await link.studioArtifacts.listQuizzes(scope)).toHaveLength(1);

      const fcRes = await link.studioArtifacts.generateFlashcards(scope, { useAi: false });
      expect(fcRes.deck).not.toBeNull();
      expect(await link.studioArtifacts.listFlashcardDecks(scope)).toHaveLength(1);

      const repRes = await link.studioArtifacts.generateReport(scope, {
        templateId: 'study_guide',
        customization: createDefaultReportCustomization('study_guide', 'en'),
        useAi: false,
      });
      expect(repRes.report).not.toBeNull();
      expect(await link.studioArtifacts.listReports(scope)).toHaveLength(1);

      // Start an in-flight AI quiz generation under User A, then switch account scope to User B
      studioStore.setUserScope('user_a');
      const inFlightQuiz = link.studioArtifacts.generateQuiz(scope, { useAi: true, questionCount: 3 });
      await vi.waitFor(() => {
        expect(releaseSlowAi).not.toBeNull();
      });
      studioStore.setUserScope('user_b');
      releaseSlowAi!();

      const dropped = await inFlightQuiz;
      expect(dropped.quiz).toBeNull();
      expect(await link.studioArtifacts.listQuizzes(scope)).toEqual([]);
    } finally {
      link.dispose();
    }
  });
});
