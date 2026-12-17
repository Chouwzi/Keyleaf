import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import {
  buildLinkedTaskToggleEdit,
  canMutateLinkedNoteBlock,
  extractDeterministicActionItems,
  filterActionItems,
  formatActionHubChatSummary,
  formatActionHubChecklist,
  formatActionHubCsv,
  formatActionHubFollowUpEmail,
  groupActionItems,
  isActionItemDueSoon,
  isActionItemOverdue,
  parseAiActionItemsJson,
  reconcileActionItemsWithNoteBlocks,
  sanitizeCsvFormulaCell,
} from './studioActionEngine';
import type { StudioActionItem } from './studioArtifactTypes';

function makeBlock(overrides: Partial<NoteBlock> = {}): NoteBlock {
  return {
    id: 'b_1',
    lectureId: 'lec_1',
    sortKey: 'a0',
    type: 'bullet',
    contentMd: '- [ ] Send architecture doc @Minh due 2026-12-20',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 85_000,
    audioEndMs: 90_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('studioActionEngine — Dual-context extraction, hedge safety, 2-way sync & CSV security', () => {
  it('extracts meeting decisions, explicit owners, and flags hedges as needs_clarification without inventing owners/dates', () => {
    const meetingBlocks: NoteBlock[] = [
      makeBlock({ id: 'h1', type: 'h2', contentMd: 'Đã chốt', audioStartMs: 60_000 }),
      makeBlock({
        id: 'd1',
        type: 'bullet',
        contentMd: 'Chốt chuyển sang OAuth2 trước tuần sau [01:05]',
        audioStartMs: 65_000,
      }),
      makeBlock({ id: 'h2', type: 'h2', contentMd: 'Việc cần làm', audioStartMs: 120_000 }),
      makeBlock({
        id: 'a1',
        type: 'bullet',
        contentMd: '@Minh triển khai OAuth2 callback due 2026-12-22 [02:10]',
        audioStartMs: 130_000,
      }),
      makeBlock({
        id: 'a2',
        type: 'bullet',
        contentMd: 'Ai đó check lại hạn mức bộ nhớ để sau xem lại [02:40]',
        audioStartMs: 160_000,
      }),
      makeBlock({ id: 'h3', type: 'h2', contentMd: 'Cần làm rõ thêm', audioStartMs: 180_000 }),
      makeBlock({
        id: 'c1',
        type: 'bullet',
        contentMd: 'Chưa chốt ngân sách cloud quý 4 [03:05]',
        audioStartMs: 185_000,
      }),
    ];

    const res = extractDeterministicActionItems({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      lectures: [
        {
          refId: 'L1',
          lecture: { id: 'lec_1', title: 'Sprint Sync', durationMs: 300_000, audioPath: 'sync.webm' },
          publicBlocks: meetingBlocks,
        },
      ],
      userName: 'Minh Nguyen',
      nowMs: 5000,
    });

    const minhTask = res.items.find((i) => i.title.includes('OAuth2 callback'));
    expect(minhTask).toBeDefined();
    expect(minhTask!.status).toBe('open');
    expect(minhTask!.assignee).toBe('Minh');
    expect(minhTask!.isMine).toBe(true);
    expect(minhTask!.dueIsoDate).toBe('2026-12-22');
    expect(minhTask!.decisionContext).toContain('OAuth2');
    expect(minhTask!.sourceRef?.audioStartMs).toBe(130_000);

    // Hedged commitment under Việc cần làm MUST become needs_clarification with null owner & date
    const hedged = res.items.find((i) => i.title.includes('để sau xem lại'));
    expect(hedged).toBeDefined();
    expect(hedged!.status).toBe('needs_clarification');
    expect(hedged!.category).toBe('clarify');
    expect(hedged!.assignee).toBeNull();
    expect(hedged!.dueDate).toBeNull();

    // Cần làm rõ thêm entry preserved with null owner/date
    const openClarify = res.items.find((i) => i.title.includes('ngân sách cloud'));
    expect(openClarify).toBeDefined();
    expect(openClarify!.status).toBe('needs_clarification');
    expect(openClarify!.assignee).toBeNull();
    expect(openClarify!.dueDate).toBeNull();

    expect(res.detectedParticipants).toContain('Minh');
  });

  it('auto-imports Need Review / Chưa hiểu Quick Marks and Study commitments with [mm:ss] jumps', () => {
    const studyBlocks: NoteBlock[] = [
      makeBlock({
        id: 'qm_1',
        type: 'audio_bookmark',
        contentMd: 'Chưa hiểu chứng minh bổ đề relaxation',
        audioStartMs: 245_000,
      }),
      makeBlock({
        id: 'qm_2',
        type: 'callout',
        calloutKind: 'note',
        contentMd: 'Need Review · 06:15',
        audioStartMs: 375_000,
      }),
      makeBlock({
        id: 'hw_1',
        type: 'bullet',
        contentMd: 'Homework: submit Dijkstra lab by 2026-12-25',
        audioStartMs: 500_000,
      }),
      makeBlock({
        id: 'rd_1',
        type: 'bullet',
        contentMd: 'Read chapter 24 on shortest paths',
        audioStartMs: 520_000,
      }),
    ];

    const res = extractDeterministicActionItems({
      scopeKind: 'lecture',
      scopeId: 'lec_study',
      lectures: [
        {
          refId: 'L1',
          lecture: { id: 'lec_study', title: 'Algorithms L4', durationMs: 600_000, audioPath: 'a.webm' },
          publicBlocks: studyBlocks,
        },
      ],
      nowMs: 5000,
    });

    const quickMark1 = res.items.find((i) => i.title.includes('chứng minh bổ đề relaxation'));
    expect(quickMark1?.origin).toBe('quick_mark');
    expect(quickMark1?.category).toBe('exam_prep');
    expect(quickMark1?.sourceRef?.audioStartMs).toBe(245_000);

    const quickMark2 = res.items.find((i) => i.title.includes('Need Review'));
    expect(quickMark2?.origin).toBe('quick_mark');
    expect(quickMark2?.sourceRef?.audioStartMs).toBe(375_000);

    expect(res.items.some((i) => i.category === 'homework' && i.dueIsoDate === '2026-12-25')).toBe(true);
    expect(res.items.some((i) => i.category === 'reading')).toBe(true);
  });

  it('enforces zero-fabrication hedge guardrails in parseAiActionItemsJson', () => {
    const rawAi = JSON.stringify({
      participants: ['Lan', 'TBD', 'someone'],
      items: [
        {
          title: 'Someone should check staging logs maybe later',
          status: 'open',
          assignee: 'TBD',
          dueDate: 'later',
          dueIsoDate: 'not-a-date',
          priority: 'medium',
          category: 'action',
          lectureRef: 'L1',
          timestamp: '04:15',
        },
        {
          title: 'Prepare release checklist',
          status: 'open',
          assignee: 'Lan',
          dueDate: '2026-12-21',
          dueIsoDate: '2026-12-21',
          priority: 'high',
          category: 'action',
          lectureRef: 'L1',
          timestamp: '05:00',
        },
      ],
    });

    const parsed = parseAiActionItemsJson(rawAi, {
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      lectures: [
        {
          refId: 'L1',
          lecture: { id: 'lec_1', title: 'Release Sync', durationMs: 600_000, audioPath: 'r.webm' },
          publicBlocks: [makeBlock({ id: 'b1', audioStartMs: 255_000 })],
        },
      ],
      nowMs: 1000,
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.detectedParticipants).toEqual(['Lan']);
    const hedged = parsed!.items[0]!;
    expect(hedged.status).toBe('needs_clarification');
    expect(hedged.category).toBe('clarify');
    expect(hedged.assignee).toBeNull();
    expect(hedged.dueDate).toBeNull();
    expect(hedged.dueIsoDate).toBeNull();

    const confirmed = parsed!.items[1]!;
    expect(confirmed.assignee).toBe('Lan');
    expect(confirmed.dueIsoDate).toBe('2026-12-21');
    expect(confirmed.sourceRef?.audioStartMs).toBe(300_000);
  });

  it('enforces Guardrail M4 2-way sync safety: blocks user_locked, retracted, and protectedBlockIds', () => {
    const editable = makeBlock({
      id: 'b_open',
      status: 'stable',
      contentMd: '- [ ] Verify schema migration',
    });
    const locked = makeBlock({
      id: 'b_locked',
      status: 'user_locked',
      contentMd: '- [ ] Locked manual edit',
    });
    const retracted = makeBlock({
      id: 'b_ret',
      status: 'retracted',
      contentMd: '- [ ] Retracted task',
    });

    expect(canMutateLinkedNoteBlock(editable)).toEqual({ ok: true });
    expect(canMutateLinkedNoteBlock(locked)).toEqual({ ok: false, reason: 'user_locked' });
    expect(canMutateLinkedNoteBlock(retracted)).toEqual({ ok: false, reason: 'retracted' });
    expect(canMutateLinkedNoteBlock(editable, new Set(['b_open']))).toEqual({
      ok: false,
      reason: 'protected',
    });

    expect(buildLinkedTaskToggleEdit(locked, 0)).toEqual({ ok: false, reason: 'user_locked' });
    expect(buildLinkedTaskToggleEdit(retracted, 0)).toEqual({ ok: false, reason: 'retracted' });
    expect(buildLinkedTaskToggleEdit(editable, 0, new Set(['b_open']))).toEqual({
      ok: false,
      reason: 'protected',
    });

    const toggled = buildLinkedTaskToggleEdit(editable, 0);
    expect(toggled).toEqual({ ok: true, contentMd: '- [x] Verify schema migration' });
  });

  it('reconciles 2-way in-note checkboxes with zero duplicate rows', () => {
    const existingManual: StudioActionItem = {
      id: 'act_existing',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      title: 'Send architecture doc',
      status: 'open',
      assignee: 'Minh',
      isMine: false,
      dueDate: null,
      dueIsoDate: null,
      priority: 'high',
      category: 'action',
      origin: 'ai',
      createdAt: 100,
      updatedAt: 100,
    };

    const noteBlocks = [
      makeBlock({
        id: 'b_cb',
        contentMd: '- [x] Send architecture doc\n- [ ] Review benchmark charts',
      }),
    ];

    const reconciled = reconcileActionItemsWithNoteBlocks({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      storedItems: [existingManual],
      lectures: [
        {
          lecture: { id: 'lec_1', title: 'Design Review', durationMs: 60_000, audioPath: '' },
          publicBlocks: noteBlocks,
        },
      ],
      nowMs: 2000,
    });

    expect(reconciled.changed).toBe(true);
    // Zero duplicates: "Send architecture doc" linked and synced to 'done'; "Review benchmark charts" imported!
    expect(reconciled.items).toHaveLength(2);
    const synced = reconciled.items.find((i) => i.id === 'act_existing')!;
    expect(synced.status).toBe('done');
    expect(synced.linkedNoteBlock).toEqual({ lectureId: 'lec_1', blockId: 'b_cb', lineIndex: 0 });
    expect(reconciled.items[1]!.title).toBe('Review benchmark charts');
    expect(reconciled.items[1]!.origin).toBe('note_checkbox');
  });

  it('neutralizes CSV formula injection (=, +, -, @, tab, CR) with strict RFC-4180 quoting (M4)', () => {
    expect(sanitizeCsvFormulaCell('=CMD("calc")')).toBe('\'=CMD("calc")');
    expect(sanitizeCsvFormulaCell('+1+2')).toBe("'+1+2");
    expect(sanitizeCsvFormulaCell('-10')).toBe("'-10");
    expect(sanitizeCsvFormulaCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(sanitizeCsvFormulaCell('\t=HYPERLINK()')).toBe("'\t=HYPERLINK()");
    expect(sanitizeCsvFormulaCell('\r+1')).toBe("'\r+1");
    expect(sanitizeCsvFormulaCell('Normal task')).toBe('Normal task');

    const dangerousItems: StudioActionItem[] = [
      {
        id: 'd1',
        schemaVersion: 1,
        scopeKind: 'lecture',
        scopeId: 'lec_1',
        title: '=CMD("evil"), "quoted"',
        details: '+12345',
        blockerOrDependency: '-2+3',
        decisionContext: '@SUM(A1)',
        status: 'open',
        assignee: 'Minh',
        isMine: false,
        dueDate: '2026-12-20',
        dueIsoDate: '2026-12-20',
        priority: 'high',
        category: 'action',
        origin: 'manual',
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];

    const csv = formatActionHubCsv(dangerousItems);
    expect(csv.startsWith('\uFEFFTitle,Status,Priority')).toBe(true);
    expect(csv).toContain(`"'=CMD(""evil""), ""quoted"""`);
    expect(csv).toContain("'+12345");
    expect(csv).toContain("'-2+3");
    expect(csv).toContain("'@SUM(A1)");
    expect(csv.includes('\r\n')).toBe(true);
  });

  it('formats Checklist, Chat Summary, Follow-Up Email and runs Due Soon / grouping cleanly', () => {
    const nowMs = new Date(2026, 11, 16, 10, 0, 0).getTime(); // 2026-12-16
    const items: StudioActionItem[] = [
      {
        id: 'i1',
        schemaVersion: 1,
        scopeKind: 'course',
        scopeId: 'crs_1',
        title: 'Finish Lab 1',
        decisionContext: 'Decided [04:00]: use Rust runtime',
        status: 'open',
        assignee: 'An',
        isMine: true,
        dueDate: '2026-12-18',
        dueIsoDate: '2026-12-18',
        priority: 'high',
        category: 'homework',
        sourceRef: { lectureId: 'lec_1', lectureTitle: 'Week 1', audioStartMs: 240_000 },
        origin: 'ai',
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: 'i2',
        schemaVersion: 1,
        scopeKind: 'course',
        scopeId: 'crs_1',
        title: 'Past overdue item',
        status: 'open',
        assignee: null,
        isMine: false,
        dueDate: '2026-12-10',
        dueIsoDate: '2026-12-10',
        priority: 'medium',
        category: 'action',
        sourceRef: { lectureId: 'lec_2', lectureTitle: 'Week 2', audioStartMs: 60_000 },
        origin: 'manual',
        createdAt: 200,
        updatedAt: 200,
      },
      {
        id: 'i3',
        schemaVersion: 1,
        scopeKind: 'course',
        scopeId: 'crs_1',
        title: 'Confirm Q4 owner',
        status: 'needs_clarification',
        assignee: null,
        isMine: false,
        dueDate: null,
        dueIsoDate: null,
        priority: 'low',
        category: 'clarify',
        origin: 'ai',
        createdAt: 300,
        updatedAt: 300,
      },
    ];

    expect(isActionItemDueSoon(items[0]!, nowMs)).toBe(true);
    expect(isActionItemOverdue(items[0]!, nowMs)).toBe(false);
    expect(isActionItemOverdue(items[1]!, nowMs)).toBe(true);
    expect(filterActionItems(items, 'due_soon', { nowMs })).toHaveLength(2);
    expect(filterActionItems(items, 'mine', { nowMs }).map((i) => i.id)).toEqual(['i1']);

    const byLecture = groupActionItems(items, 'lecture');
    expect(byLecture.map((g) => g.label)).toEqual(['Week 1', 'Week 2', 'General']);

    const byOwner = groupActionItems(items, 'owner');
    expect(byOwner[0]!.label).toBe('@An');
    expect(byOwner[1]!.label).toBe('Unassigned');

    const checklist = formatActionHubChecklist('Algorithms', items);
    expect(checklist).toContain('- [ ] Finish Lab 1 (@An · 2026-12-18 · [04:00])');
    expect(checklist).toContain('[Needs clarification]');

    const chat = formatActionHubChatSummary('Algorithms', items, 'en');
    expect(chat).toContain('Decisions:');
    expect(chat).toContain('@An:');
    expect(chat).toContain('Needs Clarification:');

    const emailVi = formatActionHubFollowUpEmail('Algorithms', items, 'vi');
    expect(emailVi).toContain('Chủ đề:');
    expect(emailVi).toContain('Phụ trách: An');
    expect(emailVi).toContain('Các điểm cần xác nhận thêm:');
  });
});
