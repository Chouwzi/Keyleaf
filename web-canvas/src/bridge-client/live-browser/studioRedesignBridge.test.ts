// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadBlobFile } from '../../shared/noteFormatting';
import { setPrivateNote, setPrivateNotesUserScope } from '../../shared/notePrivacy';
import { createDefaultReportCustomization } from '../../shared/studioReportEngine';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { createIntentRequest } from '../hostLink';
import { InMemoryHostLink } from '../inMemoryHostLink';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import { parseAiPatchJson, type PcAiClientLike } from './pcAiPipeline';
import { PcAudioPlayerController } from './pcAudioEngine';
import { StudioArtifactsStore } from './studioArtifactsStore';

afterEach(() => {
  window.localStorage.clear();
  setPrivateNotesUserScope(null);
  vi.restoreAllMocks();
});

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

  it('HIGH-2: blocks zombie persistence when a lecture is deleted or a block is marked private mid-generation', async () => {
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
    let releaseAi: (() => void) | null = null;
    const aiClient = {
      completeStructuredJson: vi.fn(
        () =>
          new Promise<{ rawContent: string }>((resolve) => {
            releaseAi = () =>
              resolve({
                rawContent: JSON.stringify({
                  title: 'Generated Report',
                  subtitle: null,
                  sections: [
                    {
                      kind: 'executive_summary',
                      heading: 'Summary',
                      bodyMd: 'Sensitive note summary',
                      citations: [{ lectureRef: 'L1', timestamp: null }],
                    },
                  ],
                }),
              });
          }),
      ),
    } as unknown as PcAiClientLike;

    const link = new BrowserLiveHostLink({
      store,
      studioArtifactsStore: studioStore,
      aiClient,
    });

    try {
      const course = store.getCourses()[0]!;
      const lecForDelete = store.createLecture(course.id, 'Lecture To Delete');
      store.applyUserCreateBlock({
        lectureId: lecForDelete.id,
        type: 'paragraph',
        contentMd: 'Confidential project budget is $1M.',
      });
      const delScope = { scopeKind: 'lecture' as const, scopeId: lecForDelete.id };
      const initialGen = studioStore.getScopeGeneration(delScope);

      // Case 1: Lecture deleted while AI report generation is in flight
      releaseAi = null;
      const inFlightReport = link.studioArtifacts.generateReport(delScope, {
        templateId: 'executive_summary',
        customization: createDefaultReportCustomization('executive_summary', 'en'),
        useAi: true,
      });
      await vi.waitFor(() => {
        expect(releaseAi).not.toBeNull();
      });

      link.send(createIntentRequest('notebook.deleteLecture', { lectureId: lecForDelete.id }, 'del_mid_flight'));
      expect(studioStore.getScopeGeneration(delScope)).toBeGreaterThan(initialGen);

      releaseAi!();
      const droppedReport = await inFlightReport;
      expect(droppedReport.report).toBeNull();
      expect(await link.studioArtifacts.listReports(delScope)).toEqual([]);

      // Direct stale-generation write to StudioArtifactsStore must also abort cleanly
      await studioStore.saveQuiz(
        {
          id: 'stale_quiz',
          schemaVersion: 1,
          scopeKind: 'lecture',
          scopeId: lecForDelete.id,
          title: 'Stale Quiz',
          difficulty: 'standard',
          language: 'en',
          questions: [],
          createdAt: 1,
          updatedAt: 1,
          sourceSignature: 'sig',
        },
        initialGen,
      );
      expect(await studioStore.listQuizzes(delScope)).toEqual([]);

      // Case 2: Course deleted while extractActionItems is in flight
      const tempCourse = store.saveCourse({
        id: null,
        title: 'Course To Delete',
        colorHex: '#10b981',
        glossaryHint: '',
      });
      const tempLec = store.createLecture(tempCourse.id, 'Temp Lecture');
      store.applyUserCreateBlock({
        lectureId: tempLec.id,
        type: 'bullet',
        contentMd: '- [ ] Ship Q4 pricing sheet by Friday',
      });
      const courseScope = { scopeKind: 'course' as const, scopeId: tempCourse.id };

      releaseAi = null;
      const inFlightActions = link.studioArtifacts.extractActionItems(courseScope, { useAi: true });
      await vi.waitFor(() => {
        expect(releaseAi).not.toBeNull();
      });
      link.send(createIntentRequest('notebook.deleteCourse', { courseId: tempCourse.id }, 'del_crs_mid_flight'));
      releaseAi!();
      const droppedActions = await inFlightActions;
      expect(droppedActions.items).toEqual([]);
      expect(await link.studioArtifacts.listActionItems(courseScope)).toEqual([]);

      // Case 3: Block marked private while AI quiz generation is in flight
      const lecForPrivacy = store.createLecture(course.id, 'Lecture Privacy Race');
      store.applyUserCreateBlock({
        lectureId: lecForPrivacy.id,
        type: 'paragraph',
        contentMd: 'Public overview of distributed locks.',
      });
      store.applyUserCreateBlock({
        lectureId: lecForPrivacy.id,
        type: 'paragraph',
        contentMd: 'Compensation details that will become private.',
      });
      const blocks = store.getBlocks(lecForPrivacy.id);
      const targetBlock = blocks[blocks.length - 1]!;
      const privScope = { scopeKind: 'lecture' as const, scopeId: lecForPrivacy.id };

      releaseAi = null;
      const inFlightQuiz = link.studioArtifacts.generateQuiz(privScope, {
        useAi: true,
        questionCount: 3,
      });
      await vi.waitFor(() => {
        expect(releaseAi).not.toBeNull();
      });

      await setPrivateNote(lecForPrivacy.id, targetBlock.id, true);
      releaseAi!();
      const droppedQuiz = await inFlightQuiz;
      expect(droppedQuiz.quiz).toBeNull();
      expect(await link.studioArtifacts.listQuizzes(privScope)).toEqual([]);
    } finally {
      link.dispose();
    }
  });

  it('LOW-1: repeated generateQuiz replaces the active scope quiz instead of accumulating orphans', async () => {
    const inMemory = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
    const lecA = inMemory.store.getLectures()[0]!;
    const scopeA = { scopeKind: 'lecture' as const, scopeId: lecA.id };
    try {
      const q1 = await inMemory.studioArtifacts.generateQuiz(scopeA, { difficulty: 'core', questionCount: 3 });
      const q2 = await inMemory.studioArtifacts.generateQuiz(scopeA, { difficulty: 'challenge', questionCount: 4 });
      expect(q1.quiz).not.toBeNull();
      expect(q2.quiz).not.toBeNull();
      const storedInMemory = await inMemory.studioArtifacts.listQuizzes(scopeA);
      expect(storedInMemory).toHaveLength(1);
      expect(storedInMemory[0]!.id).toBe(q2.quiz!.id);
      expect((await inMemory.studioArtifacts.getScopeSummary(scopeA)).quizCount).toBe(1);
    } finally {
      inMemory.dispose();
    }

    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      seedDemo: true,
    });
    const studioStore = new StudioArtifactsStore({ useMemoryOnly: true });
    const live = new BrowserLiveHostLink({ store, studioArtifactsStore: studioStore });
    const lecB = store.getLectures()[0]!;
    const scopeB = { scopeKind: 'lecture' as const, scopeId: lecB.id };
    try {
      await live.studioArtifacts.generateQuiz(scopeB, { useAi: false, difficulty: 'core', questionCount: 3 });
      const second = await live.studioArtifacts.generateQuiz(scopeB, {
        useAi: false,
        difficulty: 'standard',
        questionCount: 3,
      });
      const storedLive = await live.studioArtifacts.listQuizzes(scopeB);
      expect(storedLive).toHaveLength(1);
      expect(storedLive[0]!.id).toBe(second.quiz!.id);
      expect((await live.studioArtifacts.getScopeSummary(scopeB)).quizCount).toBe(1);
    } finally {
      live.dispose();
    }
  });

  it('LOW-2: InMemoryHostLink forwards maskSensitive across Practice & Report mock runners and regenOptions to section regen', async () => {
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: false });
    try {
      const course = link.store.saveCourse({
        id: null,
        title: 'Security Sync',
        colorHex: '#2563eb',
        glossaryHint: '',
      });
      const lecture = link.store.createLecture(course.id, 'Incident Review');
      link.store.applyUserCreateBlock({
        lectureId: lecture.id,
        type: 'h2',
        contentMd: 'Key Findings',
      });
      link.store.applyUserCreateBlock({
        lectureId: lecture.id,
        type: 'bullet',
        contentMd: 'Contact alice@corp.com or +1-415-555-0199 to rotate token keys before Friday.',
      });
      link.store.applyUserCreateBlock({
        lectureId: lecture.id,
        type: 'bullet',
        contentMd: 'Off the record: do not share bonus numbers publicly.',
      });
      const scope = { scopeKind: 'lecture' as const, scopeId: lecture.id };

      await link.studioArtifacts.saveActionItem({
        id: 'act_pii_1',
        schemaVersion: 1,
        scopeKind: 'lecture',
        scopeId: lecture.id,
        title: 'Email alice@corp.com at +1-415-555-0199 about key rotation',
        status: 'open',
        assignee: 'alice@corp.com',
        isMine: false,
        dueDate: 'Friday',
        dueIsoDate: null,
        priority: 'high',
        category: 'action',
        origin: 'manual',
        createdAt: 1000,
        updatedAt: 1000,
      });

      const quizRes = await link.studioArtifacts.generateQuiz(scope, {
        questionCount: 4,
        language: 'en',
        maskSensitive: true,
      });
      expect(quizRes.quiz).not.toBeNull();
      const quizSerialized = JSON.stringify(quizRes.quiz);
      expect(quizSerialized).not.toContain('alice@corp.com');
      expect(quizSerialized).not.toContain('415-555-0199');
      expect(quizSerialized).not.toContain('bonus numbers');

      const fcRes = await link.studioArtifacts.generateFlashcards(scope, {
        language: 'en',
        maskSensitive: true,
      });
      expect(fcRes.deck).not.toBeNull();
      const fcSerialized = JSON.stringify(fcRes.deck);
      expect(fcSerialized).not.toContain('alice@corp.com');
      expect(fcSerialized).not.toContain('415-555-0199');
      expect(fcSerialized).not.toContain('bonus numbers');

      const reportRes = await link.studioArtifacts.generateReport(scope, {
        templateId: 'meeting_minutes',
        customization: createDefaultReportCustomization('meeting_minutes', 'en'),
        maskSensitive: true,
      });
      expect(reportRes.report).not.toBeNull();
      const reportSerialized = JSON.stringify(reportRes.report);
      expect(reportSerialized).not.toContain('alice@corp.com');
      expect(reportSerialized).not.toContain('415-555-0199');
      expect(reportSerialized).not.toContain('bonus numbers');

      const actionsSection = reportRes.report!.sections.find((s) => s.kind === 'action_items')!;
      const secRes = await link.studioArtifacts.regenerateReportSection(
        scope,
        reportRes.report!,
        actionsSection.id,
        { instruction: 'Keep concise', maskSensitive: true },
      );
      expect(secRes.changed).toBe(true);
      const secSerialized = JSON.stringify(secRes.report);
      expect(secSerialized).not.toContain('alice@corp.com');
      expect(secSerialized).not.toContain('415-555-0199');
      expect(secSerialized).not.toContain('bonus numbers');
    } finally {
      link.dispose();
    }
  });

  it('MEDIUM-2: BrowserLiveHostLink merges concurrent flashcard and report edits/locks before saving', async () => {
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
    let releaseAi: ((raw: string) => void) | null = null;
    const aiClient = {
      completeStructuredJson: vi.fn(
        () =>
          new Promise<{ rawContent: string }>((resolve) => {
            releaseAi = (raw: string) => resolve({ rawContent: raw });
          }),
      ),
    } as unknown as PcAiClientLike;

    const link = new BrowserLiveHostLink({
      store,
      studioArtifactsStore: studioStore,
      aiClient,
    });

    try {
      const lecture = store.getLectures()[0]!;
      const scope = { scopeKind: 'lecture' as const, scopeId: lecture.id };

      // 1. Flashcards: manual card added mid-generation survives merge
      const initialDeckRes = await link.studioArtifacts.generateFlashcards(scope, { useAi: false });
      const initialDeck = initialDeckRes.deck!;
      releaseAi = null;
      const pendingFc = link.studioArtifacts.generateFlashcards(scope, {
        useAi: true,
        existingDeck: initialDeck,
      });
      await vi.waitFor(() => {
        expect(releaseAi).not.toBeNull();
      });

      const manualCard = {
        id: 'fc_manual_midflight',
        frontMd: 'Mid-flight manual card prompt',
        backMd: 'Mid-flight manual answer',
        topicHeading: 'Custom',
        origin: 'manual' as const,
        srs: {
          easeFactor: 2.5,
          intervalDays: 1,
          repetitions: 1,
          dueAt: 5000,
          lastReviewedAt: 4000,
          lapses: 0,
        },
        createdAt: 3000,
        updatedAt: 4000,
      };
      await link.studioArtifacts.saveFlashcardDeck({
        ...initialDeck,
        cards: [...initialDeck.cards, manualCard],
        updatedAt: 4000,
      });

      releaseAi!(
        JSON.stringify({
          title: 'Refreshed Deck',
          cards: [
            {
              frontMd: 'AI refreshed concept',
              backMd: 'AI refreshed definition',
              topicHeading: 'Core',
              lectureRef: 'L1',
              timestamp: null,
            },
          ],
        }),
      );
      const mergedFc = await pendingFc;
      expect(mergedFc.deck?.cards.some((c) => c.id === 'fc_manual_midflight')).toBe(true);
      const persistedDecks = await link.studioArtifacts.listFlashcardDecks(scope);
      expect(persistedDecks[0]!.cards.some((c) => c.id === 'fc_manual_midflight')).toBe(true);

      // 2. Report full regen: section locked mid-flight survives merge
      const customization = createDefaultReportCustomization('study_guide', 'en');
      const initialRepRes = await link.studioArtifacts.generateReport(scope, {
        templateId: 'study_guide',
        customization,
        useAi: false,
      });
      const initialReport = initialRepRes.report!;
      const firstSection = initialReport.sections[0]!;
      const secondSection = initialReport.sections[1]!;

      releaseAi = null;
      const pendingReport = link.studioArtifacts.generateReport(scope, {
        templateId: 'study_guide',
        customization,
        existingDoc: initialReport,
        useAi: true,
      });
      await vi.waitFor(() => {
        expect(releaseAi).not.toBeNull();
      });

      await link.studioArtifacts.saveReport({
        ...initialReport,
        sections: initialReport.sections.map((s) =>
          s.id === firstSection.id
            ? { ...s, bodyMd: 'Locked mid-flight user prose.', lockedByUser: true }
            : s,
        ),
        updatedAt: initialReport.updatedAt + 50,
      });

      releaseAi!(
        JSON.stringify({
          title: 'AI Report',
          subtitle: null,
          sections: initialReport.sections.map((s) => ({
            kind: s.kind,
            heading: s.heading,
            bodyMd: `AI generated body for ${s.kind}`,
            citations: [{ lectureRef: 'L1', timestamp: null }],
          })),
        }),
      );
      const mergedRep = await pendingReport;
      expect(mergedRep.report!.sections.find((s) => s.id === firstSection.id)?.bodyMd).toBe(
        'Locked mid-flight user prose.',
      );

      // 3. Report single-section regen: concurrent edit to OTHER section survives
      const preSectionDoc = mergedRep.report!;
      releaseAi = null;
      const pendingSecRegen = link.studioArtifacts.regenerateReportSection(
        scope,
        preSectionDoc,
        secondSection.id,
        { useAi: true },
      );
      await vi.waitFor(() => {
        expect(releaseAi).not.toBeNull();
      });

      await link.studioArtifacts.saveReport({
        ...preSectionDoc,
        title: 'User Renamed Report Mid-Flight',
        sections: preSectionDoc.sections.map((s) =>
          s.id === firstSection.id ? { ...s, bodyMd: 'Updated sibling section mid-flight.' } : s,
        ),
        updatedAt: preSectionDoc.updatedAt + 100,
      });

      releaseAi!(
        JSON.stringify({
          heading: 'Refreshed Second Heading',
          bodyMd: 'Regenerated target section content.',
          citations: [{ lectureRef: 'L1', timestamp: null }],
        }),
      );
      const mergedSecRes = await pendingSecRegen;
      expect(mergedSecRes.changed).toBe(true);
      expect(mergedSecRes.report.title).toBe('User Renamed Report Mid-Flight');
      expect(mergedSecRes.report.sections.find((s) => s.id === firstSection.id)?.bodyMd).toBe(
        'Updated sibling section mid-flight.',
      );
      expect(mergedSecRes.report.sections.find((s) => s.id === secondSection.id)?.bodyMd).toBe(
        'Regenerated target section content.',
      );

      // 4. Report single-section regen: if user locks target section mid-flight, refuse to overwrite
      const preLockDoc = mergedSecRes.report;
      releaseAi = null;
      const pendingLockedSec = link.studioArtifacts.regenerateReportSection(
        scope,
        preLockDoc,
        secondSection.id,
        { useAi: true },
      );
      await vi.waitFor(() => {
        expect(releaseAi).not.toBeNull();
      });

      await link.studioArtifacts.saveReport({
        ...preLockDoc,
        sections: preLockDoc.sections.map((s) =>
          s.id === secondSection.id
            ? { ...s, bodyMd: 'User locked target mid-flight.', lockedByUser: true }
            : s,
        ),
        updatedAt: preLockDoc.updatedAt + 200,
      });

      releaseAi!(
        JSON.stringify({
          heading: 'Stale AI Overwrite Attempt',
          bodyMd: 'Should NOT overwrite locked target section.',
          citations: [{ lectureRef: 'L1', timestamp: null }],
        }),
      );
      const lockedSecRes = await pendingLockedSec;
      expect(lockedSecRes.changed).toBe(false);
      expect(lockedSecRes.report.sections.find((s) => s.id === secondSection.id)?.bodyMd).toBe(
        'User locked target mid-flight.',
      );
      const persistedAfterLock = await link.studioArtifacts.listReports(scope);
      expect(persistedAfterLock[0]!.sections.find((s) => s.id === secondSection.id)?.bodyMd).toBe(
        'User locked target mid-flight.',
      );
    } finally {
      link.dispose();
    }
  });

  it('LOW-4: downloadBlobFile strips path separators and handles missing or throwing URL.createObjectURL', () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createdDownloads: string[] = [];

    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag);
      if (tag === 'a') {
        vi.spyOn(el as HTMLAnchorElement, 'click').mockImplementation(() => {
          createdDownloads.push((el as HTMLAnchorElement).download);
        });
      }
      return el;
    }) as typeof document.createElement);

    try {
      URL.createObjectURL = vi.fn(() => 'blob:mock-1');
      URL.revokeObjectURL = vi.fn();

      const okRes = downloadBlobFile('report body', 'text/markdown', '../../dir\\sub/report.md');
      expect(okRes).toEqual({ ok: true, filename: '.._.._dir_sub_report.md' });
      expect(createdDownloads).toEqual(['.._.._dir_sub_report.md']);

      const emptyNameRes = downloadBlobFile('report body', 'text/plain', '   ');
      expect(emptyNameRes).toEqual({ ok: true, filename: 'export.txt' });

      // Throwing URL.createObjectURL returns ok: false
      URL.createObjectURL = vi.fn(() => {
        throw new Error('Quota exceeded');
      });
      expect(downloadBlobFile('body', 'text/plain', 'a/b.txt')).toEqual({
        ok: false,
        filename: 'a_b.txt',
      });

      // Missing URL.createObjectURL returns ok: false
      (URL as unknown as { createObjectURL?: unknown }).createObjectURL = undefined;
      expect(downloadBlobFile('body', 'text/plain', 'c\\d.txt')).toEqual({
        ok: false,
        filename: 'c_d.txt',
      });
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});
