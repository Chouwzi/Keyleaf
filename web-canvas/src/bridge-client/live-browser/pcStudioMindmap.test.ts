import { describe, expect, it, vi } from 'vitest';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type { Course, Lecture, NoteBlock } from '../types';
import type { CourseQaStoreReader } from './pcCourseQa';
import {
  buildMindmapSourceResolver,
  runLiveStudioMindmapBranchAction,
  runLiveStudioMindmapGeneration,
  runMockStudioMindmapGeneration,
} from './pcStudioMindmap';
import { buildStudioSourceContext } from './studioSourceContext';

const course: Course = {
  id: 'crs algo#1',
  title: 'Thuật toán',
  colorHex: '#2563eb',
  glossaryHint: 'Dijkstra',
  createdAt: 1,
  updatedAt: 1,
};

function lecture(id: string, title: string): Lecture {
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

function block(id: string, lectureId: string, type: NoteBlock['type'], contentMd: string, audioStartMs = 0): NoteBlock {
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
    block('h1', 'lec_1', 'h2', '## Dijkstra', 60_000),
    block('b1', 'lec_1', 'bullet', '- Hàng đợi ưu tiên', 494_000),
    block('p1', 'lec_1', 'bullet', '- SECRET private salary memo', 500_000),
  ],
  lec_2: [block('h2', 'lec_2', 'h2', '## Bellman-Ford', 30_000), block('b2', 'lec_2', 'bullet', '- Trọng số âm')],
};

function makeStore(): CourseQaStoreReader {
  return {
    getCourses: () => [course],
    getLectures: () => [lecture('lec_1', 'Buổi 1'), lecture('lec_2', 'Buổi 2')],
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

const hidePrivate = (_lectureId: string, blocks: NoteBlock[]) => blocks.filter((b) => !b.id.startsWith('p'));

const AI_JSON = JSON.stringify({
  title: 'Thuật toán',
  layout: 'radial',
  root: {
    label: 'Thuật toán',
    children: [
      { id: 'd', label: 'Dijkstra', lectureRef: 'L1', timestamp: '08:14', children: [{ label: 'Hàng đợi ưu tiên' }] },
      { id: 'b', label: 'Bellman-Ford', lectureRef: 'L2' },
    ],
  },
});

describe('pcStudioMindmap generation (M5 privacy + hosted parity)', () => {
  it('uses an ENTITY_ID_REGEX-valid synthetic course lectureId and never leaks private blocks', async () => {
    const askQuestion = vi.fn(async () => ({ answerMd: AI_JSON, fallbackModelUsed: null }));
    const ensureSecretsHydrated = vi.fn(async () => undefined);
    const res = await runLiveStudioMindmapGeneration({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      ensureSecretsHydrated,
      filterPublicBlocks: hidePrivate,
      clock: () => 100,
    });
    expect(ensureSecretsHydrated).toHaveBeenCalledTimes(1);
    expect(askQuestion).toHaveBeenCalledTimes(1);
    const call = (askQuestion.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(call.lectureId).toMatch(/^studio_course_[A-Za-z0-9_-]+$/);
    expect(String(call.lectureId)).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
    expect(JSON.stringify(call)).not.toContain('SECRET private salary memo');
    expect(res.usedAi).toBe(true);
    expect(res.privacy.excludedPrivateCount).toBe(1);
    const dijkstra = Object.values(res.doc!.nodes).find((n) => n.label === 'Dijkstra')!;
    expect(dijkstra.sourceRef).toMatchObject({ lectureId: 'lec_1', audioStartMs: 494_000, blockId: 'b1' });
  });

  it('calls BYOK structured completion without max_tokens and falls back offline on failure', async () => {
    const completeStructuredJson = vi.fn(async () => {
      throw new Error('network down');
    });
    const res = await runLiveStudioMindmapGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      aiClient: { completeStructuredJson } as never,
      ensureSecretsHydrated: async () => undefined,
      filterPublicBlocks: hidePrivate,
      clock: () => 100,
    });
    expect(completeStructuredJson).toHaveBeenCalledTimes(1);
    const [, messages, options] = completeStructuredJson.mock.calls[0] as unknown as [unknown, Array<{ content: string }>, Record<string, unknown>];
    expect(options).not.toHaveProperty('max_tokens');
    expect(messages.map((m) => m.content).join('\n')).not.toContain('SECRET');
    expect(res.usedAi).toBe(false);
    expect(res.fallbackReason).toBe('network down');
    expect(Object.values(res.doc!.nodes).map((n) => n.label)).toContain('Hàng đợi ưu tiên');
    expect(Object.values(res.doc!.nodes).map((n) => n.label).join(' ')).not.toContain('SECRET');
  });

  it('fails closed when the privacy filter throws (no AI call, no content)', async () => {
    const askQuestion = vi.fn();
    const res = await runLiveStudioMindmapGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      filterPublicBlocks: () => {
        throw new Error('corrupt privacy storage');
      },
    });
    expect(res.doc).toBeNull();
    expect(res.privacy.privacyUnavailable).toBe(true);
    expect(askQuestion).not.toHaveBeenCalled();
    const mock = runMockStudioMindmapGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      filterPublicBlocks: () => {
        throw new Error('corrupt');
      },
    });
    expect(mock.doc).toBeNull();
  });

  it('grafts AI branch output and degrades to deterministic offline transforms', async () => {
    const base = runMockStudioMindmapGeneration({ store: makeStore(), scopeKind: 'lecture', scopeId: 'lec_1', filterPublicBlocks: hidePrivate, clock: () => 1 }).doc!;
    const target = Object.values(base.nodes).find((n) => n.label === 'Dijkstra')!;
    const askQuestion = vi.fn(async () => ({
      answerMd: JSON.stringify({ root: { label: 'Dijkstra', children: [{ label: 'Nới lỏng cạnh' }, { label: 'Độ phức tạp $O(E\\log V)$' }] } }),
      fallbackModelUsed: null,
    }));
    const expanded = await runLiveStudioMindmapBranchAction({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      filterPublicBlocks: hidePrivate,
      doc: base,
      nodeId: target.id,
      action: 'expand',
      clock: () => 2,
    });
    expect(expanded.usedAi).toBe(true);
    const kids = Object.values(expanded.doc.nodes).filter((n) => n.parentId === target.id).map((n) => n.label);
    expect(kids).toEqual(['Hàng đợi ưu tiên', 'Nới lỏng cạnh', 'Độ phức tạp $O(E\\log V)$']);

    const offline = await runLiveStudioMindmapBranchAction({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      filterPublicBlocks: hidePrivate,
      doc: base,
      nodeId: target.id,
      action: 'flowchart',
      clock: () => 3,
    });
    expect(offline.usedAi).toBe(false);
    expect(offline.changed).toBe(true);
    expect(offline.doc.layout).toBe('flowchart');
  });

  it('resolves timestamps to the nearest public block and ignores unknown refs', () => {
    const ctx = buildStudioSourceContext({ store: makeStore(), scopeKind: 'course', scopeId: course.id, filterPublicBlocks: hidePrivate })!;
    const resolve = buildMindmapSourceResolver(ctx);
    expect(resolve('L2', '00:31')).toMatchObject({ lectureId: 'lec_2', blockId: 'h2', audioStartMs: 31_000 });
    expect(resolve('L9', '00:31')).toBeUndefined();
    expect(resolve('L1', null)).toMatchObject({ lectureId: 'lec_1', audioStartMs: null });
  });
});
