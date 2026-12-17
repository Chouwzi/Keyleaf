import { describe, expect, it, vi } from 'vitest';
import type { StudioActionItem, StudioReportDocument } from '../../shared/studioArtifactTypes';
import { createDefaultReportCustomization } from '../../shared/studioReportEngine';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type { Course, Lecture, NoteBlock } from '../types';
import type { CourseQaStoreReader } from './pcCourseQa';
import {
  buildHostedReportLectureId,
  runLiveStudioReportGeneration,
  runLiveStudioReportSectionRegen,
  runMockStudioReportGeneration,
  runMockStudioReportSectionRegen,
} from './pcStudioReport';

const course: Course = {
  id: 'crs dist#2026',
  title: 'Distributed Systems',
  colorHex: '#2563eb',
  glossaryHint: 'Raft, Consensus',
  createdAt: 1,
  updatedAt: 1,
};

function makeLecture(id: string, title: string): Lecture {
  return {
    id,
    courseId: course.id,
    title,
    startedAt: id === 'lec_1' ? 10 : 20,
    endedAt: 30,
    durationMs: 3_600_000,
    status: 'COMPLETED',
    audioPath: `${id}.webm`,
  };
}

function makeBlock(
  id: string,
  lectureId: string,
  type: NoteBlock['type'],
  contentMd: string,
  audioStartMs = 0,
): NoteBlock {
  return {
    id,
    lectureId,
    sortKey: id,
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs,
    audioEndMs: audioStartMs + 1000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1,
  };
}

const BLOCKS: Record<string, NoteBlock[]> = {
  lec_1: [
    makeBlock('h1', 'lec_1', 'h2', '## Raft Leader Election', 60_000),
    makeBlock(
      'b1',
      'lec_1',
      'bullet',
      '- **Raft**: Consensus algorithm separating leader election and log replication.',
      125_000,
    ),
    makeBlock('p1', 'lec_1', 'paragraph', 'TOP SECRET private compensation note 99999', 200_000),
  ],
  lec_2: [
    makeBlock('h2', 'lec_2', 'h2', '## Log Replication', 45_000),
    makeBlock('b2', 'lec_2', 'bullet', '- Decided to require quorum writes before commit.', 90_000),
  ],
};

const SAMPLE_ACTION: StudioActionItem = {
  id: 'act_raft_1',
  schemaVersion: 1,
  scopeKind: 'course',
  scopeId: course.id,
  title: 'Verify Raft election timeout bounds',
  status: 'open',
  assignee: 'Lan',
  isMine: false,
  dueDate: 'Monday',
  priority: 'high',
  category: 'action',
  origin: 'ai',
  createdAt: 1,
  updatedAt: 1,
};

function makeStore(): CourseQaStoreReader {
  return {
    getCourses: () => [course],
    getLectures: () => [makeLecture('lec_1', 'Week 1: Raft'), makeLecture('lec_2', 'Week 2: Replication')],
    getBlocks: (id: string) => BLOCKS[id] ?? [],
    getInternalSettings: () => ({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      liveModel: 'm-fast',
      consolidatorModel: 'm-deep',
      cfAccessClientId: '',
      cfAccessClientSecret: '',
      theme: 'light',
    }),
  };
}

const hidePrivate = (_lectureId: string, blocks: NoteBlock[]) =>
  blocks.filter((b) => !b.id.startsWith('p'));

describe('pcStudioReport generation & single-section regen', () => {
  it('routes Hosted Cloud with ENTITY_ID_REGEX-valid studio_rep_* id, hydrates secrets, and never leaks private notes', async () => {
    expect(buildHostedReportLectureId('course', course.id)).toMatch(
      /^studio_rep_[A-Za-z0-9_-]+$/,
    );

    const aiResponse = JSON.stringify({
      title: 'Distributed Systems Brief',
      subtitle: 'Consensus & Replication',
      sections: [
        {
          kind: 'executive_overview',
          heading: 'Executive Overview',
          bodyMd: 'Raft achieves fault-tolerant consensus via leader election and quorum replication.',
          citations: [{ lectureRef: 'L1', timestamp: '02:05' }],
        },
        {
          kind: 'key_decisions',
          heading: 'Key Decisions',
          bodyMd: '- Quorum writes are required prior to commit.',
          citations: [{ lectureRef: 'L2', timestamp: '01:30' }],
        },
      ],
    });
    const askQuestion = vi.fn(async () => ({ answerMd: aiResponse, fallbackModelUsed: 'model-b' }));
    const ensureSecretsHydrated = vi.fn(async () => undefined);
    const onFallbackModel = vi.fn();

    const res = await runLiveStudioReportGeneration({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      templateId: 'meeting_minutes',
      customization: createDefaultReportCustomization('meeting_minutes', 'en'),
      actionItems: [SAMPLE_ACTION],
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      ensureSecretsHydrated,
      onFallbackModel,
      filterPublicBlocks: hidePrivate,
      clock: () => 500,
    });

    expect(ensureSecretsHydrated).toHaveBeenCalledTimes(1);
    expect(askQuestion).toHaveBeenCalledTimes(1);
    expect(onFallbackModel).toHaveBeenCalledWith('deep', 'model-b');
    const callArg = (askQuestion.mock.calls[0] as unknown as [Record<string, unknown>])[0]!;
    expect(String(callArg.lectureId)).toMatch(/^studio_rep_[A-Za-z0-9_-]+$/);
    expect(String(callArg.lectureId)).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
    expect(JSON.stringify(callArg)).not.toContain('TOP SECRET');
    expect(JSON.stringify(callArg)).toContain('Verify Raft election timeout bounds');

    expect(res.usedAi).toBe(true);
    expect(res.privacy.excludedPrivateCount).toBe(1);
    expect(res.report).not.toBeNull();
    expect(res.report!.title).toBe('Distributed Systems Brief');
    const overview = res.report!.sections.find((s) => s.kind === 'executive_overview')!;
    expect(overview.citations[0]).toMatchObject({
      lectureId: 'lec_1',
      blockId: 'b1',
      audioStartMs: 125_000,
    });
    const actionsSection = res.report!.sections.find((s) => s.kind === 'action_items')!;
    expect(actionsSection.bodyMd).toContain('Verify Raft election timeout bounds');
  });

  it('calls BYOK without max_tokens, falls back deterministically offline, and preserves locked sections', async () => {
    const base = runMockStudioReportGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      templateId: 'executive_summary',
      customization: createDefaultReportCustomization('executive_summary', 'en'),
      filterPublicBlocks: hidePrivate,
      clock: () => 100,
    }).report!;

    const lockedDoc: StudioReportDocument = {
      ...base,
      sections: base.sections.map((s, idx) =>
        idx === 0
          ? { ...s, heading: 'Locked Summary', bodyMd: 'User verified overview', lockedByUser: true }
          : s,
      ),
    };

    const completeStructuredJson = vi.fn(async () => {
      throw new Error('offline timeout');
    });
    const ensureSecretsHydrated = vi.fn(async () => undefined);

    const res = await runLiveStudioReportGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      templateId: 'executive_summary',
      customization: createDefaultReportCustomization('executive_summary', 'en'),
      existingDoc: lockedDoc,
      aiClient: { completeStructuredJson } as never,
      ensureSecretsHydrated,
      filterPublicBlocks: hidePrivate,
      clock: () => 200,
    });

    expect(ensureSecretsHydrated).toHaveBeenCalledTimes(1);
    expect(completeStructuredJson).toHaveBeenCalledTimes(1);
    const [, messages, options] = completeStructuredJson.mock.calls[0] as unknown as [
      unknown,
      Array<{ content: string }>,
      Record<string, unknown>,
    ];
    expect(options).not.toHaveProperty('max_tokens');
    expect(messages.map((m) => m.content).join('\n')).not.toContain('TOP SECRET');

    expect(res.usedAi).toBe(false);
    expect(res.fallbackReason).toBe('offline timeout');
    expect(res.report).not.toBeNull();
    expect(res.report!.sections[0]!.heading).toBe('Locked Summary');
    expect(res.report!.sections[0]!.bodyMd).toBe('User verified overview');
    expect(res.report!.sections[0]!.lockedByUser).toBe(true);
    expect(JSON.stringify(res.report)).not.toContain('TOP SECRET');
  });

  it('fails closed when privacy filter throws (zero AI calls, null report)', async () => {
    const askQuestion = vi.fn();
    const res = await runLiveStudioReportGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      templateId: 'study_guide',
      customization: createDefaultReportCustomization('study_guide', 'en'),
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      filterPublicBlocks: () => {
        throw new Error('privacy store locked');
      },
    });

    expect(res.report).toBeNull();
    expect(res.privacy.privacyUnavailable).toBe(true);
    expect(askQuestion).not.toHaveBeenCalled();

    const mockRes = runMockStudioReportGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      templateId: 'study_guide',
      customization: createDefaultReportCustomization('study_guide', 'en'),
      filterPublicBlocks: () => {
        throw new Error('privacy store locked');
      },
    });
    expect(mockRes.report).toBeNull();
    expect(mockRes.privacy.privacyUnavailable).toBe(true);
  });

  it('regenerates ONE section via AI or deterministic fallback while leaving all other sections and locks intact', async () => {
    const base = runMockStudioReportGeneration({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      templateId: 'executive_summary',
      customization: createDefaultReportCustomization('executive_summary', 'en'),
      filterPublicBlocks: hidePrivate,
      clock: () => 10,
    }).report!;

    const withLockedFirst: StudioReportDocument = {
      ...base,
      sections: base.sections.map((s, idx) =>
        idx === 0
          ? { ...s, heading: 'Pinned Intro', bodyMd: 'Do not touch me', lockedByUser: true }
          : s,
      ),
    };
    const targetSection = withLockedFirst.sections[1]!;

    const askQuestion = vi.fn(async () => ({
      answerMd: JSON.stringify({
        heading: 'Refined Key Concepts',
        bodyMd: '- **Raft Consensus**: Separates leader election from log replication.',
        citations: [{ lectureRef: 'L1', timestamp: '02:05' }],
      }),
      fallbackModelUsed: null,
    }));

    const aiRegen = await runLiveStudioReportSectionRegen({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      doc: withLockedFirst,
      sectionId: targetSection.id,
      instruction: 'Focus on Raft guarantees',
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      filterPublicBlocks: hidePrivate,
      clock: () => 20,
    });

    expect(aiRegen.usedAi).toBe(true);
    expect(aiRegen.changed).toBe(true);
    expect(aiRegen.report.sections[0]!.heading).toBe('Pinned Intro');
    expect(aiRegen.report.sections[0]!.bodyMd).toBe('Do not touch me');
    expect(aiRegen.report.sections[0]!.lockedByUser).toBe(true);
    expect(aiRegen.report.sections[1]!.heading).toBe('Refined Key Concepts');
    expect(aiRegen.report.sections[1]!.bodyMd).toContain('Raft Consensus');
    expect(aiRegen.report.sections[1]!.lockedByUser).toBe(false);

    // Offline single-section fallback + mock runner
    const offlineRegen = await runLiveStudioReportSectionRegen({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      doc: withLockedFirst,
      sectionId: targetSection.id,
      filterPublicBlocks: hidePrivate,
      clock: () => 30,
    });
    expect(offlineRegen.usedAi).toBe(false);
    expect(offlineRegen.changed).toBe(true);
    expect(offlineRegen.report.sections[0]!.bodyMd).toBe('Do not touch me');
    expect(offlineRegen.report.sections[1]!.lockedByUser).toBe(false);

    const mockRegen = runMockStudioReportSectionRegen({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      doc: withLockedFirst,
      sectionId: targetSection.id,
      filterPublicBlocks: hidePrivate,
      clock: () => 40,
    });
    expect(mockRegen.changed).toBe(true);
    expect(mockRegen.report.sections[0]!.lockedByUser).toBe(true);
  });
});
